import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type ChatInputCommandInteraction,
  LabelBuilder,
  MessageFlags,
  type MessageActionRowComponentBuilder,
  type MessageComponentInteraction,
  ModalBuilder,
  type ModalSubmitInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { and, eq, gt, inArray } from "drizzle-orm";
import { config } from "../config.js";
import { say } from "../copy.js";
import { db } from "../db/client.js";
import { pollOptions, rehearsalPolls, scheduledJobs } from "../db/schema.js";
import {
  addDays,
  dayLabel,
  formatClockRange,
  formatDuration,
  formatMinutes,
  formatWindow,
  parseMinutes,
  parseTimeRange,
  zonedDate,
  zonedToUtc,
} from "../time.js";
import { CANT_MAKE_EMOJI, POLL_EMOJIS, pollEmoji, upcomingRehearsals } from "../rehearsals.js";

// Component custom IDs: navi-reh:<draftId>:<action>
export const REHEARSAL_PREFIX = "navi-reh:";

const PICKER_DAYS = 25; // select menus hold at most 25 options
// Preset windows in the time dropdown: default length, starting 10 AM through 6 PM.
const PRESET_START_HOURS = [10, 11, 12, 13, 14, 15, 16, 17, 18];
const CUSTOM_TIME = "custom";
const TIME_INPUT_ID = "time";
const MIN_LENGTH_MINUTES = 60;
const MAX_LENGTH_MINUTES = 8 * 60;
const DRAFT_TTL_MS = 30 * 60_000;
// How long the poll can stay open, in hours. POLL_DURATION_HOURS is the default and always offered.
const DURATION_CHOICES = [6, 12, 24, 48, 72, 120, 168];

const durationChoices = () =>
  [...new Set([...DURATION_CHOICES, config.rehearsal.pollDurationHours])].sort((a, b) => a - b);

interface DayWindow {
  start: number; // minutes after local midnight
  length: number; // minutes
}

// The admin's in-progress poll. Kept in memory: a restart just means running the command again.
interface Draft {
  channelId: string;
  guildId: string;
  createdBy: string;
  days: Map<string, DayWindow>; // "2026-10-10" -> window
  editing: string | null;
  pollHours: number; // how long voting stays open
  warning: string | null;
  touchedAt: number;
}

const drafts = new Map<string, Draft>();

function pruneDrafts() {
  const cutoff = Date.now() - DRAFT_TTL_MS;
  for (const [id, draft] of drafts) if (draft.touchedAt < cutoff) drafts.delete(id);
}

const defaultWindow = (): DayWindow => ({
  start: parseMinutes(config.rehearsal.defaultStart),
  length: config.rehearsal.defaultHours * 60,
});

const sortedDays = (draft: Draft) => [...draft.days.keys()].sort();

// Dates the day picker offers: tomorrow through PICKER_DAYS days out.
function pickerDates() {
  const today = zonedDate(new Date());
  return Array.from({ length: PICKER_DAYS }, (_, i) => addDays(today, i + 1));
}

// Days that already have a scheduled rehearsal or an option in a poll that's still open
// (or waiting on the creator's decision).
async function takenDates(): Promise<Set<string>> {
  const now = new Date();
  const [scheduled, polled] = await Promise.all([
    upcomingRehearsals(),
    db
      .select({ startsAt: pollOptions.startsAt })
      .from(pollOptions)
      .innerJoin(rehearsalPolls, eq(pollOptions.pollId, rehearsalPolls.id))
      .where(
        and(inArray(rehearsalPolls.status, ["open", "awaiting_decision"]), gt(pollOptions.startsAt, now)),
      ),
  ]);
  return new Set([...scheduled, ...polled].map((r) => zonedDate(r.startsAt)));
}

// Saturday and Sunday of the next weekend with no rehearsal or open poll on either day, to
// pre-select in a new panel. Skips weekends that start before the poll would close or that
// fall outside the picker. Returns [] if no weekend qualifies.
async function nextOpenWeekend(): Promise<string[]> {
  const booked = await takenDates();
  const estimatedClose = Date.now() + config.rehearsal.pollDurationHours * 3_600_000;
  const dates = pickerDates();
  const isSaturday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() === 6;

  for (const saturday of dates.filter(isSaturday)) {
    const sunday = addDays(saturday, 1);
    if (!dates.includes(sunday)) break;
    if (booked.has(saturday) || booked.has(sunday)) continue;
    if (windowInstants(saturday, defaultWindow()).startsAt.getTime() <= estimatedClose) continue;
    return [saturday, sunday];
  }
  return [];
}

function windowInstants(date: string, w: DayWindow) {
  const startsAt = zonedToUtc(date, formatMinutes(w.start));
  return { startsAt, endsAt: new Date(startsAt.getTime() + w.length * 60_000) };
}

function render(draftId: string, draft: Draft) {
  const id = (action: string) => `${REHEARSAL_PREFIX}${draftId}:${action}`;
  const days = sortedDays(draft);
  const hasDays = days.length > 0;

  const lines = days.map((date, i) => {
    const { startsAt, endsAt } = windowInstants(date, draft.days.get(date)!);
    const marker = date === draft.editing ? "  ◀ *editing*" : "";
    return `${pollEmoji(i, days.length)} ${formatWindow(startsAt, endsAt)}${marker}`;
  });

  const content = [
    "**🧚 New rehearsal poll**",
    `Pick up to ${POLL_EMOJIS.length} days. Pick a day under *Edit time for…* to change its time.`,
    `The poll pings <@&${config.memberRoleId}> in <#${draft.channelId}> and closes in ${formatDuration(draft.pollHours)}. Change that under *Voting lasts…*.`,
    "",
    hasDays ? lines.join("\n") : "*No days picked yet.*",
    draft.warning ? `\n${draft.warning}` : "",
  ].join("\n");

  const daySelect = new StringSelectMenuBuilder()
    .setCustomId(id("days"))
    .setPlaceholder("Pick days")
    .setMinValues(0)
    .setMaxValues(POLL_EMOJIS.length)
    .addOptions(
      pickerDates().map((date) =>
        new StringSelectMenuOptionBuilder()
          .setValue(date)
          .setLabel(dayLabel(date))
          .setDefault(draft.days.has(date)),
      ),
    );

  const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(daySelect),
  ];

  if (hasDays) {
    const editSelect = new StringSelectMenuBuilder()
      .setCustomId(id("edit"))
      .setPlaceholder("Edit time for…")
      .addOptions(
        days.map((date, i) =>
          new StringSelectMenuOptionBuilder()
            .setValue(date)
            .setLabel(dayLabel(date))
            .setEmoji(pollEmoji(i, days.length))
            .setDefault(date === draft.editing),
        ),
      );
    rows.push(new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(editSelect));
    rows.push(new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(timeSelect(id, draft)));
  }

  // Discord allows 5 rows: days, edit, time, duration, buttons.
  const durationSelect = new StringSelectMenuBuilder()
    .setCustomId(id("duration"))
    .setPlaceholder("Voting lasts…")
    .addOptions(
      durationChoices().map((hours) =>
        new StringSelectMenuOptionBuilder()
          .setValue(String(hours))
          .setLabel(`Voting lasts ${formatDuration(hours)}`)
          .setDefault(hours === draft.pollHours),
      ),
    );
  rows.push(new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(durationSelect));

  const buttons = [
    new ButtonBuilder()
      .setCustomId(id("submit"))
      .setLabel("Send poll")
      .setEmoji("🧚")
      .setStyle(ButtonStyle.Success)
      .setDisabled(!hasDays),
  ];
  if (days.length > 1) {
    buttons.push(
      new ButtonBuilder().setCustomId(id("all")).setLabel("Use this time for all days").setStyle(ButtonStyle.Secondary),
    );
  }
  buttons.push(new ButtonBuilder().setCustomId(id("discard")).setLabel("Discard").setStyle(ButtonStyle.Secondary));
  rows.push(new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(buttons));

  return { content, components: rows };
}

const windowValue = (w: DayWindow) => `${w.start}-${w.length}`;

// Preset windows, plus the day's current time if it was typed in, plus "Custom…".
function timeSelect(id: (action: string) => string, draft: Draft) {
  const current = draft.editing ? draft.days.get(draft.editing) : undefined;
  const length = config.rehearsal.defaultHours * 60;
  const presets: DayWindow[] = PRESET_START_HOURS.map((h) => ({ start: h * 60, length }));
  const isCurrent = (w: DayWindow) => !!current && w.start === current.start && w.length === current.length;

  const options = presets.map((w) =>
    new StringSelectMenuOptionBuilder()
      .setValue(windowValue(w))
      .setLabel(formatClockRange(w.start, w.length))
      .setDefault(isCurrent(w)),
  );
  if (current && !presets.some(isCurrent)) {
    options.push(
      new StringSelectMenuOptionBuilder()
        .setValue(windowValue(current))
        .setLabel(formatClockRange(current.start, current.length))
        .setDescription("Custom time")
        .setDefault(true),
    );
  }
  options.push(
    new StringSelectMenuOptionBuilder()
      .setValue(CUSTOM_TIME)
      .setLabel("Custom…")
      .setDescription("Type any time, e.g. 1:30-4:30pm")
      .setEmoji("✏️"),
  );

  return new StringSelectMenuBuilder().setCustomId(id("time")).setPlaceholder("Time").addOptions(options);
}

function customTimeModal(draftId: string, date: string, current: DayWindow) {
  return new ModalBuilder()
    .setCustomId(`${REHEARSAL_PREFIX}${draftId}:custom`)
    .setTitle(`Rehearsal time: ${dayLabel(date)}`)
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("Start and end time")
        .setDescription("e.g. 2-5pm, 1:30-4:30pm, 11am-2pm or 18:00-21:00")
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId(TIME_INPUT_ID)
            .setStyle(TextInputStyle.Short)
            .setValue(formatClockRange(current.start, current.length))
            .setMaxLength(40)
            .setRequired(true),
        ),
    );
}

export async function handleRehearsal(interaction: ChatInputCommandInteraction) {
  if (!interaction.inGuild() || !interaction.channel?.isSendable()) {
    await interaction.reply({
      content: "**Watch out!** I can't post a poll in this channel.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  pruneDrafts();
  const draftId = interaction.id;
  const defaultDays = await nextOpenWeekend();
  const draft: Draft = {
    channelId: interaction.channelId,
    guildId: interaction.guildId,
    createdBy: interaction.user.id,
    days: new Map(defaultDays.map((date) => [date, defaultWindow()])),
    editing: defaultDays[0] ?? null,
    pollHours: config.rehearsal.pollDurationHours,
    warning: null,
    touchedAt: Date.now(),
  };
  drafts.set(draftId, draft);
  await interaction.reply({ ...render(draftId, draft), flags: MessageFlags.Ephemeral });
}

export async function handleRehearsalComponent(interaction: MessageComponentInteraction) {
  const [, draftId, action] = interaction.customId.split(":");
  const draft = drafts.get(draftId);
  if (!draft || Date.now() - draft.touchedAt > DRAFT_TTL_MS) {
    drafts.delete(draftId);
    await interaction.update({ content: say("panelExpired"), components: [] });
    return;
  }
  draft.touchedAt = Date.now();
  draft.warning = null;

  const editing = draft.editing ? draft.days.get(draft.editing) : undefined;

  switch (action) {
    case "days": {
      if (!interaction.isStringSelectMenu()) return;
      const next = new Map<string, DayWindow>();
      for (const date of interaction.values) next.set(date, draft.days.get(date) ?? defaultWindow());
      draft.days = next;
      if (!draft.editing || !next.has(draft.editing)) draft.editing = sortedDays(draft)[0] ?? null;
      break;
    }
    case "edit":
      if (!interaction.isStringSelectMenu()) return;
      draft.editing = interaction.values[0] ?? draft.editing;
      break;
    case "time": {
      if (!interaction.isStringSelectMenu() || !draft.editing || !editing) return;
      const value = interaction.values[0];
      if (value === CUSTOM_TIME) {
        await interaction.showModal(customTimeModal(draftId, draft.editing, editing));
        return;
      }
      const [start, length] = value.split("-").map(Number);
      draft.days.set(draft.editing, { start, length });
      break;
    }
    case "duration": {
      if (!interaction.isStringSelectMenu()) return;
      const hours = Number(interaction.values[0]);
      if (durationChoices().includes(hours)) draft.pollHours = hours;
      break;
    }
    case "all":
      if (editing) for (const date of draft.days.keys()) draft.days.set(date, { ...editing });
      break;
    case "discard":
      drafts.delete(draftId);
      await interaction.update({ content: "Poll discarded. 🧚", components: [] });
      return;
    case "submit":
      return submit(interaction, draftId, draft);
  }

  await interaction.update(render(draftId, draft));
}

// The "Custom…" time pop-up was submitted. It was opened from the panel, so update the panel.
export async function handleRehearsalModal(interaction: ModalSubmitInteraction) {
  if (!interaction.isFromMessage()) return;
  const [, draftId] = interaction.customId.split(":");
  const draft = drafts.get(draftId);
  if (!draft || Date.now() - draft.touchedAt > DRAFT_TTL_MS) {
    drafts.delete(draftId);
    await interaction.update({ content: say("panelExpired"), components: [] });
    return;
  }
  draft.touchedAt = Date.now();
  draft.warning = null;

  const text = interaction.fields.getTextInputValue(TIME_INPUT_ID).trim();
  const parsed = parseTimeRange(text);
  if (!parsed) {
    draft.warning = `**Hey!** I couldn't read "${text}" as a time. Try something like \`1:30-4:30pm\`.`;
  } else if (parsed.length < MIN_LENGTH_MINUTES || parsed.length > MAX_LENGTH_MINUTES) {
    draft.warning = `**Watch out!** Rehearsals need to be ${MIN_LENGTH_MINUTES / 60}–${MAX_LENGTH_MINUTES / 60} hours long.`;
  } else if (draft.editing && draft.days.has(draft.editing)) {
    draft.days.set(draft.editing, parsed);
  }
  await interaction.update(render(draftId, draft));
}

async function submit(interaction: MessageComponentInteraction, draftId: string, draft: Draft) {
  const hours = draft.pollHours;
  const duration = formatDuration(hours);
  const windows = sortedDays(draft).map((date) => windowInstants(date, draft.days.get(date)!));
  if (windows.length === 0) return;

  // Every option has to start after voting ends, or the result would be useless.
  const estimatedClose = new Date(Date.now() + hours * 3_600_000);
  const tooSoon = windows.filter((w) => w.startsAt <= estimatedClose);
  if (tooSoon.length > 0) {
    draft.warning = `**Watch out!** These start before the poll closes in ${duration}: ${tooSoon
      .map((w) => formatWindow(w.startsAt, w.endsAt))
      .join(", ")}. Pick later days, move the times or shorten the voting.`;
    await interaction.update(render(draftId, draft));
    return;
  }

  await interaction.deferUpdate();

  const channel = await interaction.client.channels.fetch(draft.channelId).catch(() => null);
  if (!channel?.isSendable()) {
    await interaction.editReply({ content: "**Watch out!** I can't post in that channel anymore.", components: [] });
    return;
  }

  // A normal message with one line per option, plus a ❌ "can't make any" line. Votes are
  // reactions (see closePoll). ❌ isn't a poll option, so it's never counted as a time.
  // The creator's mention shows their name but doesn't ping: allowedMentions only lets the role through.
  const single = windows.length === 1;
  const emojis = windows.map((_, i) => pollEmoji(i, windows.length));
  const vars = { role: `<@&${config.memberRoleId}>`, duration };
  const content = [
    say(single ? "pollPostedSingle" : "pollPosted", vars),
    "",
    ...windows.map((w, i) => `${emojis[i]} **${formatWindow(w.startsAt, w.endsAt)}**`),
    `${CANT_MAKE_EMOJI} ${say(single ? "pollCantMakeSingle" : "pollCantMake")}`,
    "",
    say(single ? "pollHowToVoteSingle" : "pollHowToVote"),
    say("pollStartedBy", { user: `<@${draft.createdBy}>` }),
  ].join("\n");

  const message = await channel.send({ content, allowedMentions: { roles: [config.memberRoleId] } });
  const closesAt = new Date(message.createdTimestamp + hours * 3_600_000);

  try {
    // Navi adds each reaction first so voting is one tap.
    for (const emoji of [...emojis, CANT_MAKE_EMOJI]) await message.react(emoji);

    await db.transaction(async (tx) => {
      const [poll] = await tx
        .insert(rehearsalPolls)
        .values({
          guildId: draft.guildId,
          channelId: draft.channelId,
          messageId: message.id,
          createdBy: draft.createdBy,
          closesAt,
        })
        .returning();
      await tx.insert(pollOptions).values(
        windows.map((w, i) => ({
          pollId: poll.id,
          answerId: i + 1,
          emoji: emojis[i],
          startsAt: w.startsAt,
          endsAt: w.endsAt,
        })),
      );
      await tx.insert(scheduledJobs).values({ kind: "close_poll", refId: poll.id, runAt: closesAt });
    });
  } catch (err) {
    // Don't leave a poll up that Navi will never close (e.g. missing Add Reactions permission).
    await message.delete().catch(() => {});
    throw err;
  }

  drafts.delete(draftId);
  await interaction.editReply({
    content: say("pollSent", { channel: `<#${draft.channelId}>`, duration }),
    components: [],
  });
}
