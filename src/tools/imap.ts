import { randomBytes } from "node:crypto";
import { ImapFlow, type SearchObject } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import type { CustomTool } from "../types.js";

// Read-only IMAP access plus draft creation. Drafts are stored with IMAP APPEND;
// there is deliberately no SMTP code in this module, so it cannot send mail.

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const IMAP_HOST = process.env.IMAP_HOST;
const IMAP_PORT = Number(process.env.IMAP_PORT ?? 993);
const IMAP_SECURE = (process.env.IMAP_SECURE ?? "true") !== "false";
const IMAP_USER = process.env.IMAP_USER;
const IMAP_PASS = process.env.IMAP_PASS;
const IMAP_FROM = process.env.IMAP_FROM ?? IMAP_USER;
const IMAP_DRAFTS_FOLDER = process.env.IMAP_DRAFTS_FOLDER;

const MAX_RESULTS_CAP = 50;
const DEFAULT_BODY_CHARS = 20_000;

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

/** Opens a connection, runs `fn`, and always logs out afterwards. */
async function withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  if (!IMAP_HOST || !IMAP_USER || !IMAP_PASS) {
    throw new Error("IMAP_HOST, IMAP_USER and IMAP_PASS must be set");
  }
  const client = new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: IMAP_SECURE,
    auth: { user: IMAP_USER, pass: IMAP_PASS },
    logger: false,
    disableAutoIdle: true,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/** Runs `fn` with `folder` opened read-only (EXAMINE), so nothing gets marked as read. */
async function withFolder<T>(folder: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  return withImap(async (client) => {
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      return await fn(client);
    } finally {
      lock.release();
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

function formatAddresses(list?: Array<{ name?: string; address?: string }>): string {
  return (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address ?? "")).join(", ");
}

function addressText(value?: AddressObject | AddressObject[]): string {
  if (!value) return "";
  return (Array.isArray(value) ? value : [value]).map((a) => a.text).join(", ");
}

function toDate(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === "") return undefined;
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date for ${field}: ${String(value)}`);
  return date;
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// MIME building (drafts)
// ---------------------------------------------------------------------------

/** Removes CR/LF so user input cannot inject extra headers. */
function headerValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** RFC 2047 encoded-word for non-ASCII header text. */
function encodeWord(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Encodes display names in a comma-separated address list ("Naam <a@b.be>, c@d.be"). */
function encodeAddressList(value: string): string {
  return headerValue(value)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^"?(.*?)"?\s*<([^>]+)>$/);
      if (!match) return part;
      const name = match[1].trim();
      return name ? `${encodeWord(name.replace(/"/g, ""))} <${match[2]}>` : `<${match[2]}>`;
    })
    .join(", ");
}

function base64Body(content: string): string {
  return Buffer.from(content, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
}

interface DraftInput {
  to?: string;
  cc?: string;
  subject: string;
  body?: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
}

function buildDraft(input: DraftInput): string {
  const domain = IMAP_FROM?.split("@")[1]?.replace(/>.*$/, "") ?? "localhost";
  const headers = [
    `From: ${encodeAddressList(IMAP_FROM ?? "")}`,
    ...(input.to ? [`To: ${encodeAddressList(input.to)}`] : []),
    ...(input.cc ? [`Cc: ${encodeAddressList(input.cc)}`] : []),
    `Subject: ${encodeWord(headerValue(input.subject))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString("hex")}@${domain}>`,
    ...(input.inReplyTo ? [`In-Reply-To: ${headerValue(input.inReplyTo)}`] : []),
    ...(input.references ? [`References: ${headerValue(input.references)}`] : []),
    "MIME-Version: 1.0",
  ];

  const part = (type: string, content: string) =>
    [`Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", base64Body(content)];

  let bodyLines: string[];
  if (input.html && input.body) {
    const boundary = `alt_${randomBytes(8).toString("hex")}`;
    bodyLines = [
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      ...part("text/plain", input.body),
      `--${boundary}`,
      ...part("text/html", input.html),
      `--${boundary}--`,
    ];
  } else if (input.html) {
    bodyLines = part("text/html", input.html);
  } else {
    bodyLines = part("text/plain", input.body ?? "");
  }

  return [...headers, ...bodyLines, ""].join("\r\n");
}

/** Finds the drafts folder: IMAP_DRAFTS_FOLDER, else the \Drafts special-use folder, else "Drafts". */
async function resolveDraftsFolder(client: ImapFlow): Promise<string> {
  if (IMAP_DRAFTS_FOLDER) return IMAP_DRAFTS_FOLDER;
  const folders = await client.list();
  return folders.find((f) => f.specialUse === "\\Drafts")?.path ?? "Drafts";
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const listFoldersTool: CustomTool = {
  definition: {
    name: "imap__list_folders",
    description: "Lists all folders of the IMAP mailbox with total and unread message counts.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  handler: async () =>
    withImap(async (client) => {
      const folders = await client.list({ statusQuery: { messages: true, unseen: true } });
      const lines = folders.map((f) => {
        const special = f.specialUse ? `  ${f.specialUse}` : "";
        return `${f.path}  (${f.status?.messages ?? "?"} messages, ${f.status?.unseen ?? "?"} unread)${special}`;
      });
      return text(lines.join("\n") || "No folders found.");
    }),
};

const listMessagesTool: CustomTool = {
  definition: {
    name: "imap__list_messages",
    description:
      "Lists messages in an IMAP folder, newest first, with UID, sender, subject, date and flags — no body. " +
      "All filters are optional and combined with AND. Use the UID with imap__get_message to read a message.",
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Folder path (default: INBOX). See imap__list_folders." },
        unreadOnly: { type: "boolean", description: "Only messages without the \\Seen flag" },
        from: { type: "string", description: "Sender address or name contains this text" },
        to: { type: "string", description: "Recipient address or name contains this text" },
        subject: { type: "string", description: "Subject contains this text" },
        text: { type: "string", description: "Headers or body contain this text" },
        since: { type: "string", description: "Received on or after this date (YYYY-MM-DD)" },
        before: { type: "string", description: "Received before this date (YYYY-MM-DD)" },
        maxResults: { type: "number", description: `Maximum number of messages (default: 10, max: ${MAX_RESULTS_CAP})` },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const folder = (args.folder as string | undefined) || "INBOX";
    const maxResults = Math.min(Math.max(Number(args.maxResults ?? 10), 1), MAX_RESULTS_CAP);

    const query: SearchObject = {};
    if (args.unreadOnly) query.seen = false;
    if (args.from) query.from = args.from as string;
    if (args.to) query.to = args.to as string;
    if (args.subject) query.subject = args.subject as string;
    if (args.text) query.text = args.text as string;
    const since = toDate(args.since, "since");
    const before = toDate(args.before, "before");
    if (since) query.since = since;
    if (before) query.before = before;
    if (Object.keys(query).length === 0) query.all = true;

    return withFolder(folder, async (client) => {
      const uids = (await client.search(query, { uid: true })) || [];
      if (uids.length === 0) return text("No messages found.");

      const selected = [...uids].sort((a, b) => b - a).slice(0, maxResults);
      const messages = [];
      for await (const msg of client.fetch(selected, { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true })) {
        messages.push(msg);
      }
      messages.sort((a, b) => b.uid - a.uid);

      const lines = messages.map((m, i) => {
        const env = m.envelope;
        const flags = m.flags?.size ? `  [${[...m.flags].join(" ")}]` : "";
        const date = env?.date ?? m.internalDate;
        return (
          `${i + 1}. UID ${m.uid}${flags}\n` +
          `   From: ${formatAddresses(env?.from)}\n` +
          `   Subject: ${env?.subject ?? ""}\n` +
          `   Date: ${date ? new Date(date).toISOString() : ""}`
        );
      });
      const header = `${uids.length} match(es) in ${folder}, showing ${messages.length}:`;
      return text(`${header}\n\n${lines.join("\n\n")}`);
    });
  },
};

const getMessageTool: CustomTool = {
  definition: {
    name: "imap__get_message",
    description:
      "Retrieves a message by UID: headers, body text (HTML converted to text) and the list of attachments. " +
      "The folder is opened read-only, so the message is not marked as read.",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "number", description: "Message UID from imap__list_messages" },
        folder: { type: "string", description: "Folder path (default: INBOX)" },
        maxChars: { type: "number", description: `Truncate the body after this many characters (default: ${DEFAULT_BODY_CHARS})` },
      },
      required: ["uid"],
    },
  },
  handler: async (args) => {
    const folder = (args.folder as string | undefined) || "INBOX";
    const uid = Number(args.uid);
    const maxChars = Number(args.maxChars ?? DEFAULT_BODY_CHARS);

    return withFolder(folder, async (client) => {
      const msg = await client.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
      if (!msg || !msg.source) return text(`Message UID ${uid} not found in ${folder}.`);

      const parsed = await simpleParser(msg.source);
      let body = parsed.text?.trim() || (parsed.html ? stripHtml(parsed.html) : "");
      if (body.length > maxChars) body = `${body.slice(0, maxChars)}\n\n[... truncated, ${body.length} chars total]`;

      const attachments = parsed.attachments.map(
        (a) => `- ${a.filename ?? "(unnamed)"} (${a.contentType}, ${a.size} bytes)`
      );
      const lines = [
        `UID: ${uid}`,
        `Folder: ${folder}`,
        `From: ${addressText(parsed.from)}`,
        `To: ${addressText(parsed.to)}`,
        ...(parsed.cc ? [`Cc: ${addressText(parsed.cc)}`] : []),
        `Subject: ${parsed.subject ?? ""}`,
        `Date: ${parsed.date?.toISOString() ?? ""}`,
        `Message-ID: ${parsed.messageId ?? ""}`,
        ...(msg.flags?.size ? [`Flags: ${[...msg.flags].join(" ")}`] : []),
        ...(attachments.length ? [`Attachments:\n${attachments.join("\n")}`] : []),
        "",
        body,
      ];
      return text(lines.join("\n"));
    });
  },
};

const createDraftTool: CustomTool = {
  definition: {
    name: "imap__create_draft",
    description:
      "Saves a draft in the mailbox's Drafts folder (IMAP APPEND). It is never sent — the user reviews and sends it " +
      "from their mail client. To draft a reply, pass replyToUid (and replyToFolder): the draft then gets the " +
      "threading headers, and To/Subject default to the original sender and 'Re: <subject>'.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient(s), comma-separated, e.g. 'Jan <jan@example.com>, b@example.com'" },
        cc: { type: "string", description: "CC recipient(s), comma-separated" },
        subject: { type: "string", description: "Subject" },
        body: { type: "string", description: "Plain-text body" },
        html: { type: "string", description: "HTML body; combined with body as multipart/alternative when both are given" },
        replyToUid: { type: "number", description: "UID of the message being replied to" },
        replyToFolder: { type: "string", description: "Folder of the message being replied to (default: INBOX)" },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const draft: DraftInput = {
      to: args.to as string | undefined,
      cc: args.cc as string | undefined,
      subject: (args.subject as string | undefined) ?? "",
      body: args.body as string | undefined,
      html: args.html as string | undefined,
    };
    if (!draft.body && !draft.html) throw new Error("Provide body and/or html");

    return withImap(async (client) => {
      if (args.replyToUid !== undefined) {
        const folder = (args.replyToFolder as string | undefined) || "INBOX";
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          const original = await client.fetchOne(
            String(Number(args.replyToUid)),
            { uid: true, headers: ["message-id", "references", "reply-to", "from", "subject"] },
            { uid: true }
          );
          if (!original || !original.headers) {
            throw new Error(`Message UID ${String(args.replyToUid)} not found in ${folder}`);
          }
          const parsed = await simpleParser(original.headers);
          if (parsed.messageId) {
            draft.inReplyTo = parsed.messageId;
            const refs = Array.isArray(parsed.references) ? parsed.references : parsed.references ? [parsed.references] : [];
            draft.references = [...refs, parsed.messageId].join(" ");
          }
          draft.to ||= addressText(parsed.replyTo) || addressText(parsed.from);
          if (!draft.subject) {
            const subject = parsed.subject ?? "";
            draft.subject = /^re:/i.test(subject) ? subject : `Re: ${subject}`;
          }
        } finally {
          lock.release();
        }
      }

      const draftsFolder = await resolveDraftsFolder(client);
      const res = await client.append(draftsFolder, buildDraft(draft), ["\\Draft", "\\Seen"]);
      if (!res) throw new Error(`Could not save draft in ${draftsFolder}`);
      return text(
        `Draft saved in ${draftsFolder}${res.uid ? ` (UID ${res.uid})` : ""}. Not sent.\n` +
          `To: ${draft.to ?? ""}\nSubject: ${draft.subject}`
      );
    });
  },
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export const imapTools: CustomTool[] = [listFoldersTool, listMessagesTool, getMessageTool, createDraftTool];
