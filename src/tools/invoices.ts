import type { CustomTool } from "../types.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Base URL of the invoicing platform's API server (without /partner/v1). */
const INVOICES_URL = process.env.INVOICES_URL?.replace(/\/$/, "");
/** Key with the scopes accounts:read, invoices:read and invoices:write. */
const INVOICES_API_KEY = process.env.INVOICES_API_KEY;

const TIMEOUT_MS = 15_000;
/** Invoice dates are shown as calendar days in this time zone. */
const TIME_ZONE = "Europe/Brussels";

const STATES = ["DRAFT", "SENT", "PAID", "CANCELED"] as const;
const TAX_RATES = [0, 6, 21] as const;

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

type Query = Record<string, string | number | undefined>;

async function invoicesRequest<T>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  { query, body }: { query?: Query; body?: Record<string, unknown> } = {},
): Promise<T> {
  if (!INVOICES_URL) throw new Error("INVOICES_URL is not set");
  if (!INVOICES_API_KEY) throw new Error("INVOICES_API_KEY is not set");

  const url = new URL(`${INVOICES_URL}/partner/v1${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
  }
  const res = await fetch(url, {
    method,
    headers: {
      "X-Api-Key": INVOICES_API_KEY,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    // Errors look like { error: { code, message } }; the message names the wrong fields.
    const raw = await res.text().catch(() => "");
    let message = raw.slice(0, 300) || res.statusText;
    try {
      message = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? message;
    } catch {
      // not JSON: keep the raw text
    }
    throw new Error(`invoices HTTP ${res.status}: ${message}`);
  }
  return (await res.json()) as T;
}

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

/** Ids end up in the URL path, so accept nothing but a MongoDB ObjectId. */
function requireId(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{24}$/i.test(value)) {
    throw new Error(`Invalid ${name}: ${String(value)} (expected the 24-character id, not the invoice number)`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

interface InvoiceLine {
  description: string;
  qty: number;
  unitPrice: number;
}

interface Invoice {
  id: string;
  number: string;
  state: string;
  editable: boolean;
  accountId: string;
  accountName?: string;
  date?: string;
  duedate?: string;
  label?: string;
  reference?: string;
  attn?: string;
  taxRate?: number;
  documentTemplateId?: string;
  lines?: InvoiceLine[];
  subTotal?: number;
  vat?: number;
  total?: number;
}

interface Account {
  id: string;
  name: string;
  category?: string;
  vat?: string;
}

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE });
const day = (value?: string) => (value ? dayFormat.format(new Date(value)) : "-");
const amount = (value?: number) => (value === undefined ? "-" : `€${value.toFixed(2)}`);

function formatInvoiceRow(i: Invoice): string {
  const bits = [
    i.number,
    i.state,
    day(i.date),
    i.accountName ?? `account=${i.accountId}`,
    i.label,
    `excl. ${amount(i.subTotal)}`,
    `incl. ${amount(i.total)}`,
    i.editable ? "editable" : undefined,
    `id=${i.id}`,
  ];
  return `  ${bits.filter(Boolean).join("  ")}`;
}

function formatInvoice(i: Invoice): string {
  const rows: Array<[string, string | undefined]> = [
    ["id", i.id],
    ["state", `${i.state}${i.editable ? " (editable)" : " (read-only here)"}`],
    ["account", [i.accountName, `id=${i.accountId}`].filter(Boolean).join("  ")],
    ["date", day(i.date)],
    ["due", day(i.duedate)],
    ["label", i.label],
    ["reference", i.reference],
    ["attn", i.attn],
    ["template", i.documentTemplateId],
  ];
  const lines = (i.lines ?? []).map(
    (l) => `  - ${l.description}: ${l.qty} × ${amount(l.unitPrice)} = ${amount(l.qty * l.unitPrice)}`,
  );
  return [
    `Invoice ${i.number}`,
    ...rows.filter(([, value]) => value).map(([name, value]) => `  ${name}: ${value}`),
    "Lines:",
    ...lines,
    `Subtotal ${amount(i.subTotal)}, VAT ${i.taxRate ?? "?"}% ${amount(i.vat)}, total ${amount(i.total)}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Tool: find_accounts
// ---------------------------------------------------------------------------

const findAccountsTool: CustomTool = {
  definition: {
    name: "invoices__find_accounts",
    description:
      "Finds customer accounts of the invoicing platform by name, alias or tag. " +
      "Gives the account id that invoices__create_draft needs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part of the name. Omit to list all accounts." },
        limit: { type: "number", description: "Max results, 1-100 (default: 20)." },
        offset: { type: "number", description: "Results to skip (default: 0)." },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const accounts = await invoicesRequest<Account[]>("GET", "/accounts", {
      query: {
        q: args.query as string | undefined,
        limit: (args.limit as number | undefined) ?? 20,
        offset: args.offset as number | undefined,
      },
    });
    if (!accounts.length) return text("No accounts found.");
    const rows = accounts.map((a) => `  ${[a.name, a.category, a.vat, `id=${a.id}`].filter(Boolean).join("  ")}`);
    return text(`Accounts (${accounts.length}):\n${rows.join("\n")}`);
  },
};

// ---------------------------------------------------------------------------
// Tools: list / get
// ---------------------------------------------------------------------------

const listInvoicesTool: CustomTool = {
  definition: {
    name: "invoices__list",
    description:
      "Lists or searches invoices, newest invoice date first, without their lines. " +
      "Use invoices__get for one invoice in full.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Searches number, label, reference and account name." },
        state: { type: "string", enum: [...STATES], description: "Only invoices in this state." },
        account_id: { type: "string", description: "Only invoices of this account." },
        limit: { type: "number", description: "Max results, 1-100 (default: 20)." },
        offset: { type: "number", description: "Results to skip (default: 0)." },
      },
      required: [],
    },
  },
  handler: async (args) => {
    const limit = (args.limit as number | undefined) ?? 20;
    const invoices = await invoicesRequest<Invoice[]>("GET", "/invoices", {
      query: {
        q: args.query as string | undefined,
        state: args.state as string | undefined,
        accountId: args.account_id as string | undefined,
        limit,
        offset: args.offset as number | undefined,
      },
    });
    if (!invoices.length) return text("No invoices found.");
    // The API gives no total, so say when there may be more: sums over one page mislead.
    const more = invoices.length === limit ? " — there may be more, use offset" : "";
    return text(`Invoices (${invoices.length}${more}):\n${invoices.map(formatInvoiceRow).join("\n")}`);
  },
};

const getInvoiceTool: CustomTool = {
  definition: {
    name: "invoices__get",
    description: "Gets one invoice with its lines and totals.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice id (from invoices__list), not the invoice number." },
      },
      required: ["id"],
    },
  },
  handler: async (args) =>
    text(formatInvoice(await invoicesRequest<Invoice>("GET", `/invoices/${requireId(args.id, "id")}`))),
};

// ---------------------------------------------------------------------------
// Tools: create_draft / update_draft
// The API only makes drafts and only changes drafts made with this key's
// partner. Checking and sending an invoice happens in the platform itself.
// ---------------------------------------------------------------------------

const INVOICE_PROPERTIES = {
  number: {
    type: "string",
    description: "Invoice number; must be unique. Look up the latest with invoices__list and follow its format.",
  },
  account_id: { type: "string", description: "Account id (from invoices__find_accounts)." },
  lines: {
    type: "array",
    minItems: 1,
    maxItems: 200,
    description: "All lines of the invoice.",
    items: {
      type: "object",
      properties: {
        description: { type: "string" },
        qty: { type: "number" },
        unitPrice: { type: "number", description: "Price per unit in euro, excluding VAT." },
      },
      required: ["description", "qty", "unitPrice"],
      additionalProperties: false,
    },
  },
  date: { type: "string", description: "Invoice date, YYYY-MM-DD (default: today)." },
  duedate: { type: "string", description: "Due date, YYYY-MM-DD (default: one month after the invoice date)." },
  label: { type: "string", description: "Short description of the invoice." },
  reference: { type: "string", description: "Reference of the customer, e.g. a PO number." },
  attn: { type: "string", description: "For the attention of." },
  tax_rate: { type: "number", enum: [...TAX_RATES], description: "VAT rate in percent (default: 21)." },
  template_id: {
    type: "string",
    description: "Document template id. Default for a new draft: the template of the account's latest invoice.",
  },
} as const;

/** Tool argument → API field, only for the arguments that were given. */
function toFields(args: Record<string, unknown>): Record<string, unknown> {
  const names: Record<keyof typeof INVOICE_PROPERTIES, string> = {
    number: "number",
    account_id: "accountId",
    lines: "lines",
    date: "date",
    duedate: "duedate",
    label: "label",
    reference: "reference",
    attn: "attn",
    tax_rate: "taxRate",
    template_id: "documentTemplateId",
  };
  return Object.fromEntries(
    Object.entries(names)
      .filter(([name]) => args[name] !== undefined)
      .map(([name, field]) => [field, args[name]]),
  );
}

const createDraftTool: CustomTool = {
  definition: {
    name: "invoices__create_draft",
    description:
      "Creates a DRAFT invoice. It is never sent: the user checks and sends it in the invoicing platform. " +
      "Confirm the account, number, lines and prices with the user first.",
    inputSchema: {
      type: "object",
      properties: INVOICE_PROPERTIES,
      required: ["number", "account_id", "lines"],
    },
  },
  handler: async (args) => {
    const fields = toFields(args);
    fields.accountId = requireId(args.account_id, "account_id");
    if (!fields.documentTemplateId) {
      const [latest] = await invoicesRequest<Invoice[]>("GET", "/invoices", {
        query: { accountId: fields.accountId as string, limit: 1 },
      });
      // Without one, the API uses the only template or names the choices in its error.
      if (latest?.documentTemplateId) fields.documentTemplateId = latest.documentTemplateId;
    }
    const invoice = await invoicesRequest<Invoice>("POST", "/invoices", { body: fields });
    return text(`Draft created, not sent.\n${formatInvoice(invoice)}`);
  },
};

const updateDraftTool: CustomTool = {
  definition: {
    name: "invoices__update_draft",
    description:
      "Changes a DRAFT invoice that was created through this hub; other invoices are refused. " +
      "Only the given fields change, but `lines` replaces the whole list. A new date doesn't move the due date.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice id, not the invoice number." },
        ...INVOICE_PROPERTIES,
      },
      required: ["id"],
    },
  },
  handler: async (args) => {
    const id = requireId(args.id, "id");
    const fields = toFields(args);
    if (!Object.keys(fields).length) throw new Error("Nothing to change: give at least one field");
    const invoice = await invoicesRequest<Invoice>("PATCH", `/invoices/${id}`, { body: fields });
    return text(`Draft updated.\n${formatInvoice(invoice)}`);
  },
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export const invoicesTools: CustomTool[] = [
  findAccountsTool,
  listInvoicesTool,
  getInvoiceTool,
  createDraftTool,
  updateDraftTool,
];
