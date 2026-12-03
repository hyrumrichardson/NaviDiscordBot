import {
  ActionRowBuilder,
  type ChatInputCommandInteraction,
  MessageFlags,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
  StringSelectMenuOptionBuilder,
} from "discord.js";
import { and, eq, gt } from "drizzle-orm";
import { say } from "../copy.js";
import { db } from "../db/client.js";
import { rehearsals } from "../db/schema.js";
import { addRsvp, announceRsvp, upcomingRehearsals } from "../rehearsals.js";
import { formatWindow } from "../time.js";

export const RSVP_SELECT_ID = "navi-rsvp";
// Select menus hold at most 25 options.
const MAX_OPTIONS = 25;

// Show a private dropdown of every rehearsal that hasn't started yet.
export async function handleRsvp(interaction: ChatInputCommandInteraction) {
  const upcoming = await upcomingRehearsals();
  if (upcoming.length === 0) {
    await interaction.reply({ content: say("noRehearsal"), flags: MessageFlags.Ephemeral });
    return;
  }

  const select = new StringSelectMenuBuilder()
    .setCustomId(RSVP_SELECT_ID)
    .setPlaceholder("Pick a rehearsal")
    .addOptions(
      upcoming
        .slice(0, MAX_OPTIONS)
        .map((r) =>
          new StringSelectMenuOptionBuilder()
            .setValue(String(r.id))
            .setLabel(formatWindow(r.startsAt, r.endsAt)),
        ),
    );

  await interaction.reply({
    content: say("rsvpPick"),
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)],
    flags: MessageFlags.Ephemeral,
  });
}

// Opt in to reminders for the picked rehearsal (for anyone who missed the poll), and tell the
// channel. Someone already on the list gets the private reply only, so repeats don't spam it.
// Reacting with the winning time on a decided poll does the same (see rsvpFromReaction).
export async function handleRsvpSelect(interaction: StringSelectMenuInteraction) {
  // Re-check: the dropdown could outlive the rehearsal being cancelled or starting.
  const [rehearsal] = await db
    .select()
    .from(rehearsals)
    .where(
      and(
        eq(rehearsals.id, Number(interaction.values[0])),
        eq(rehearsals.status, "scheduled"),
        gt(rehearsals.startsAt, new Date()),
      ),
    );
  if (!rehearsal) {
    await interaction.update({ content: say("alreadyGone"), components: [] });
    return;
  }

  const added = await addRsvp(rehearsal.id, interaction.user.id);
  const when = formatWindow(rehearsal.startsAt, rehearsal.endsAt);
  await interaction.update({
    content: say(added ? "rsvpConfirmed" : "rsvpAlready", { when }),
    components: [],
  });

  // The poll's channel, or where the command was run.
  if (added) await announceRsvp(interaction.client, rehearsal, interaction.user.id, interaction.channelId);
}
