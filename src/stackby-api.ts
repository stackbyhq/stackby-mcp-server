/**
 * Stackby API client for MCP server.
 * Uses dedicated MCP API only: /api/v1/mcp/* (existing developer API is unchanged).
 * In HTTP (hosted) mode, API key and URL come from request context; in stdio mode from process.env.
 */
import { getApiKeyFromContext, getApiUrlFromContext, getBearerTokenFromContext } from "./request-context.js";

const DEFAULT_BASE_URL = process.env.STACKBY_API_URL || "https://stackby.com";
const ENV_API_KEY = process.env.STACKBY_API_KEY || "";
const ENV_BEARER_TOKEN = process.env.STACKBY_BEARER_TOKEN || "";
const MCP_API = "/api/v1/mcp";

function getEffectiveApiKey(): string {
  const fromContext = getApiKeyFromContext();
  if (fromContext) return fromContext;
  return ENV_API_KEY.trim();
}

function getEffectiveBearerToken(): string {
  const fromContext = getBearerTokenFromContext();
  if (fromContext) return fromContext;
  return ENV_BEARER_TOKEN.trim();
}

function getEffectiveBaseUrl(): string {
  const fromContext = getApiUrlFromContext();
  if (fromContext) return fromContext.replace(/\/$/, "");
  return DEFAULT_BASE_URL.replace(/\/$/, "");
}

export function hasApiKey(): boolean {
  return Boolean(getEffectiveApiKey());
}

export function hasAuthCredential(): boolean {
  return Boolean(getEffectiveApiKey() || getEffectiveBearerToken());
}

function getAuthMode(): "bearer" | "api_key" | "none" {
  if (getEffectiveBearerToken()) return "bearer";
  if (getEffectiveApiKey()) return "api_key";
  return "none";
}

/** Returns the base URL actually in use (for error messages). */
export function getApiBaseUrl(): string {
  return getEffectiveBaseUrl();
}

function authHeaders(): HeadersInit {
  const bearerToken = getEffectiveBearerToken();
  if (bearerToken) {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bearerToken}`,
    };
  }

  const key = getEffectiveApiKey();
  if (!key) {
    throw new Error("No auth credential set. Provide STACKBY_API_KEY or STACKBY_BEARER_TOKEN in MCP config, or send X-Stackby-API-Key / Authorization: Bearer <token> (hosted).");
  }
  return {
    "Content-Type": "application/json",
    "x-api-key": key,
    Authorization: `Bearer ${key}`,
  };
}

/**
 * Backend sendResponseAuthentication.js sends MCP routes as "plain": the raw payload
 * (body.data) is sent, not { data: body.data }. So we accept both shapes.
 */
function normalizeResponse<T>(body: unknown): { data: T } {
  if (body != null && typeof body === "object" && "data" in body && (body as { data?: unknown }).data !== undefined) {
    return { data: (body as { data: T }).data };
  }
  return { data: body as T };
}

async function request<T>(path: string, options: RequestInit = {}): Promise<{ data: T }> {
  const base = getEffectiveBaseUrl();
  const url = path.startsWith("http") ? path : `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const res = await fetch(url, {
    ...options,
    headers: { ...authHeaders(), ...(options.headers as Record<string, string>) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error ?? body?.message ?? res.statusText;
    console.error("[Stackby MCP API] Request failed", {
      method: options.method ?? "GET",
      url,
      status: res.status,
      statusText: res.statusText,
      authMode: getAuthMode(),
      responseError: body?.error,
      responseMessage: body?.message,
      responseBody: body,
    });
    throw new Error(`Stackby API ${res.status}: ${msg}`);
  }
  return normalizeResponse<T>(body);
}

export interface Workspace {
  id: string;
  name: string;
}

export interface Stack {
  stackId: string;
  workspaceId: string;
  stackName: string;
  info?: string;
  color?: string;
  icon?: string;
  createdAt?: string;
}

/** GET /api/v1/mcp/workspaces — list workspaces (MCP API only). */
export async function getWorkspaces(): Promise<Workspace[]> {
  const out = await request<Workspace[]>(`${MCP_API}/workspaces`, { method: "GET" });
  return Array.isArray(out.data) ? out.data : [];
}

/** POST /api/v1/mcp/stacks — list stacks in a workspace. Body: { workspaceId }. */
export async function getStacks(workspaceId: string, workspaceName?: string): Promise<{ list: Stack[]; workspaceName: string }> {
  const out = await request<Array<{ stackId?: string; stackName: string; workspaceId: string; color?: string; icon?: string }>>(`${MCP_API}/stacks`, {
    method: "POST",
    body: JSON.stringify({ workspaceId }),
  });
  const raw = Array.isArray(out.data) ? out.data : [];
  const list: Stack[] = raw.map((s) => ({
    stackId: s.stackId ?? "",
    stackName: s.stackName,
    workspaceId: s.workspaceId,
    color: s.color,
    icon: s.icon,
  }));
  return { list, workspaceName: workspaceName ?? "" };
}

/** Fetch all stacks across all workspaces (for list_stacks tool). */
export async function getAllStacks(): Promise<Array<Stack & { workspaceName?: string }>> {
  const workspaces = await getWorkspaces();
  const all: Array<Stack & { workspaceName?: string }> = [];
  for (const ws of workspaces) {
    try {
      const { list, workspaceName } = await getStacks(ws.id, ws.name);
      for (const s of list) {
        all.push({ ...s, workspaceName });
      }
    } catch (e) {
      // skip workspace on error (e.g. no access)
    }
  }
  return all;
}

export interface Table {
  id: string;
  name: string;
}

/** GET /api/v1/mcp/stacks/:stackId/tables — list tables in a stack (MCP API only). */
export async function getTables(stackId: string): Promise<Table[]> {
  const out = await request<Table[]>(`${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables`, { method: "GET" });
  return Array.isArray(out.data) ? out.data : [];
}

export interface TableField {
  id: string;
  name: string;
  type: string;
  key?: string;
  label?: string;
}

export interface TableView {
  id: string;
  name: string;
  tableId: string;
  type?: string;
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/columns — list columns (MCP API only). */
export async function getTableColumns(stackId: string, tableId: string): Promise<TableField[]> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/columns`;
  const out = await request<TableField[]>(path, { method: "GET" });
  return Array.isArray(out.data) ? out.data : [];
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/views — list all visible views (MCP API only). */
export async function getTableViewList(stackId: string, tableId: string): Promise<TableView[]> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/views`;
  const out = await request<TableView[]>(path, { method: "GET" });
  return Array.isArray(out.data) ? out.data : [];
}

/** POST /api/v1/mcp/stacks/:stackId/tables/:tableId/views — create a view (forwards to viewActions create). */
export async function createView(
  stackId: string,
  tableId: string,
  body: {
    name: string;
    type?: string;
    copyMode?: "new" | "duplicate";
    copyViewId?: string;
    sequenceViewId?: string;
    filters?: unknown;
    description?: string;
    groupLevels?: unknown;
    isPersonal?: unknown;
    password?: string;
  }
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/views`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** PATCH /api/v1/mcp/stacks/:stackId/tables/:tableId/views/:viewId — rename a view. */
export async function renameView(
  stackId: string,
  tableId: string,
  viewId: string,
  body: { name: string; description?: string }
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`;
  const out = await request<unknown>(path, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** DELETE /api/v1/mcp/stacks/:stackId/tables/:tableId/views/:viewId — soft-delete a view. */
export async function deleteView(stackId: string, tableId: string, viewId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`;
  const out = await request<unknown>(path, { method: "DELETE" });
  return out.data;
}

export interface DescribeTableResult {
  id: string;
  name: string;
  fields: TableField[];
  views: TableView[];
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId — describe table (single API: id, name, fields, views). */
export async function describeTable(stackId: string, tableId: string): Promise<DescribeTableResult> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}`;
  const out = await request<DescribeTableResult>(path, { method: "GET" });
  const d = out.data;
  return {
    id: d?.id ?? tableId,
    name: d?.name ?? tableId,
    fields: Array.isArray(d?.fields) ? d.fields : [],
    views: Array.isArray(d?.views) ? d.views : [],
  };
}

export interface TableRecord {
  id: string;
  field: Record<string, unknown>;
}

/** Options for list rows — aligned with rowList.js query params. */
export interface GetRowListOptions {
  maxRecords?: number;
  offset?: number;
  rowIds?: string[];
  pageSize?: number;
  view?: string;
  viewId?: string;
  filter?: string;
  sort?: string;
  latest?: string;
  filterByFormula?: string;
  conjuction?: string;
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/rows — list rows (MCP API). Passes all opts as query params. */
export async function getRowList(
  stackId: string,
  tableId: string,
  opts: GetRowListOptions = {}
): Promise<TableRecord[]> {
  const maxRecords = Math.min(Math.max(1, opts.maxRecords ?? opts.pageSize ?? 100), 100);
  const offset = Math.max(0, opts.offset ?? 0);
  const params = new URLSearchParams();
  params.set("maxrecord", String(maxRecords));
  params.set("offset", String(offset));
  if (opts.rowIds && opts.rowIds.length > 0) {
    params.set("rowIds", opts.rowIds.join(","));
  }
  if (opts.view != null && opts.view !== "") params.set("view", opts.view);
  if (opts.viewId != null && opts.viewId !== "") params.set("view", opts.viewId);
  if (opts.filter != null && opts.filter !== "") params.set("filter", opts.filter);
  if (opts.sort != null && opts.sort !== "") params.set("sort", opts.sort);
  if (opts.latest != null && opts.latest !== "") params.set("latest", opts.latest);
  if (opts.filterByFormula != null && opts.filterByFormula !== "") params.set("filterByFormula", opts.filterByFormula);
  if (opts.conjuction != null && opts.conjuction !== "") params.set("conjuction", opts.conjuction);
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows?${params.toString()}`;
  const out = await request<TableRecord[]>(path, { method: "GET" });
  return Array.isArray(out.data) ? out.data : [];
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/rows/:recordId — get one record (MCP API). */
export async function getRecord(
  stackId: string,
  tableId: string,
  recordId: string
): Promise<TableRecord | null> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(recordId)}`;
  const out = await request<TableRecord | TableRecord[]>(path, { method: "GET" });
  const data = out.data;
  if (Array.isArray(data)) return data.length > 0 ? data[0] : null;
  return data && typeof data === "object" ? (data as TableRecord) : null;
}

export interface SearchRecordsResult {
  rowIds: string[];
  rowname: string[];
  fields: Array<Record<string, unknown>>;
}

/** POST /api/v1/mcp/stacks/:stackId/tables/:tableId/search — search rows (MCP API). */
export async function searchRecords(
  stackId: string,
  tableId: string,
  searchTerm: string,
  opts: { columnId?: string; maxRecords?: number } = {}
): Promise<SearchRecordsResult> {
  let columnId = opts.columnId?.trim();
  if (!columnId) {
    const columns = await getTableColumns(stackId, tableId);
    columnId = columns.length > 0 ? columns[0].id : "";
  }
  const maxRecord = Math.min(Math.max(1, opts.maxRecords ?? 100), 99999);
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/search`;
  const body = { search: searchTerm, columnId: columnId || undefined, maxRecords: maxRecord };
  const out = await request<SearchRecordsResult | SearchRecordsResult[]>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const data = out.data;
  const first = Array.isArray(data) ? data[0] : data;
  if (!first || !(first as SearchRecordsResult).rowIds) {
    return { rowIds: [], rowname: [], fields: [] };
  }
  const f = first as SearchRecordsResult;
  return { rowIds: f.rowIds ?? [], rowname: f.rowname ?? [], fields: f.fields ?? [] };
}

// --- Write APIs (Phase 3) ---

/** POST /api/v1/mcp/stacks/:stackId/tables/:tableId/rows — create row(s) (MCP API). */
export async function createRow(
  stackId: string,
  tableId: string,
  fields: Record<string, unknown>
): Promise<TableRecord[]> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows`;
  const body = { records: [{ field: fields }] };
  const out = await request<TableRecord[]>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return Array.isArray(out.data) ? out.data : [];
}

/** POST /api/v1/mcp/stacks/:stackId/tables/:tableId/rows/update — update rows (MCP API). */
export async function updateRows(
  stackId: string,
  tableId: string,
  records: Array<{ id: string; fields: Record<string, unknown> }>
): Promise<TableRecord[]> {
  if (records.length === 0) return [];
  if (records.length > 10) throw new Error("update_records supports at most 10 records per request.");
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows/update`;
  const body = {
    records: records.map((r) => ({ id: r.id, field: r.fields })),
  };
  const out = await request<TableRecord[]>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return Array.isArray(out.data) ? out.data : [];
}

/** DELETE /api/v1/mcp/stacks/:stackId/tables/:tableId/rows — soft-delete rows (MCP API). */
export async function deleteRows(
  stackId: string,
  tableId: string,
  recordIds: string[]
): Promise<{ records: Array<{ id: string; deleted: boolean }> }> {
  if (recordIds.length === 0) return { records: [] };
  if (recordIds.length > 10) throw new Error("delete_records supports at most 10 records per request.");
  const query = recordIds.map((id) => `rowIds=${encodeURIComponent(id)}`).join("&");
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows?${query}`;
  const out = await request<{ records: Array<{ id: string; deleted: boolean }> }>(path, {
    method: "DELETE",
  });
  return out.data ?? { records: [] };
}

// --- Stack Create API ---

export interface CreateStackResult {
  stackId?: string;
  stackName?: string;
  workspaceId?: string;
  color?: string;
  icon?: string;
  [key: string]: unknown;
}

export interface CreateStackTemplateMeta {
  tableSummaries?: string[];
  warnings?: string[];
}

export interface CreateStackWithTemplateResult {
  stack: CreateStackResult;
  /** Present when the API applied a `tables` template server-side (developer stackCreate). */
  template?: CreateStackTemplateMeta;
}

function normalizeCreateStackResponse(body: unknown): {
  stack: CreateStackResult;
  template?: CreateStackTemplateMeta;
  error?: string;
  message?: string;
} {
  if (!body || typeof body !== "object") {
    return { stack: {} };
  }

  const obj = body as Record<string, unknown>;
  const template = obj.template as CreateStackTemplateMeta | undefined;
  const error = typeof obj.error === "string" ? obj.error : undefined;
  const message = typeof obj.message === "string" ? obj.message : undefined;

  if (obj.data !== undefined) {
    const data = obj.data as
      | CreateStackResult
      | CreateStackResult[]
      | { stack?: CreateStackResult | CreateStackResult[]; template?: CreateStackTemplateMeta };
    if (data && typeof data === "object" && "stack" in data) {
      const nested = data as { stack?: CreateStackResult | CreateStackResult[]; template?: CreateStackTemplateMeta };
      return {
        stack: Array.isArray(nested.stack) ? nested.stack[0] ?? {} : nested.stack ?? {},
        template: nested.template ?? template,
        error,
        message,
      };
    }
    return {
      stack: Array.isArray(data) ? data[0] ?? {} : data ?? {},
      template,
      error,
      message,
    };
  }

  if (Array.isArray(obj.stack)) {
    return {
      stack: (obj.stack[0] as CreateStackResult) ?? {},
      template,
      error,
      message,
    };
  }

  if (obj.stack && typeof obj.stack === "object") {
    return {
      stack: obj.stack as CreateStackResult,
      template,
      error,
      message,
    };
  }

  const { template: _template, error: _error, message: _message, ...stack } = obj;
  return {
    stack: stack as CreateStackResult,
    template,
    error,
    message,
  };
}

/** POST /api/v1/mcp/stacks/create — create a new stack (base) in a workspace. Optional `tables` are applied on the server. */
export async function createStack(
  workspaceId: string,
  name: string,
  opts: { color?: string; icon?: string; tables?: unknown[] } = {}
): Promise<CreateStackWithTemplateResult> {
  const path = `${MCP_API}/stacks/create`;
  const body: Record<string, unknown> = {
    name: name.trim(),
    workspaceId,
  };
  if (opts.color) body.color = opts.color;
  if (opts.icon) body.icon = opts.icon;
  if (opts.tables && opts.tables.length > 0) body.tables = opts.tables;

  const base = getEffectiveBaseUrl();
  const url = `${base}${path}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { ...authHeaders() },
    body: JSON.stringify(body),
  });
  const full = normalizeCreateStackResponse(await res.json().catch(() => ({})));
  if (!res.ok) {
    const msg = full?.error ?? full?.message ?? res.statusText;
    console.error("[Stackby MCP API] Request failed", {
      method: "POST",
      url,
      status: res.status,
      statusText: res.statusText,
      authMode: getAuthMode(),
      responseError: full?.error,
      responseMessage: full?.message,
      responseBody: full,
    });
    throw new Error(`Stackby API ${res.status}: ${msg}`);
  }
  return {
    stack: full.stack ?? {},
    template: full.template,
  };
}

// --- Schema APIs (Phase 4: create only) ---

export interface CreateTableResult {
  tableId?: string;
  name?: string;
  [key: string]: unknown;
}

export interface CreateTableColumn {
  name: string;
  type?: string;
  typeOptions?: unknown;
  defaultValue?: unknown;
  showType?: unknown;
}

/** POST /api/v1/mcp/stacks/:stackId/tables — create a table in a stack (MCP API). */
export async function createTable(
  stackId: string,
  name: string,
  _description?: string,
  columns?: CreateTableColumn[]
): Promise<CreateTableResult> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables`;
  const body: Record<string, unknown> = { name: name.trim() };
  if (columns && columns.length > 0) {
    body.columns = columns;
  }
  const out = await request<CreateTableResult>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return out.data ?? {};
}

/** PATCH /api/v1/mcp/stacks/:stackId/tables/:tableId — update table name and/or description. */
export async function updateTable(
  stackId: string,
  tableId: string,
  body: { name?: string; description?: string }
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}`;
  const out = await request<unknown>(path, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** DELETE /api/v1/mcp/stacks/:stackId/tables/:tableId — delete a table. */
export async function deleteTable(stackId: string, tableId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}`;
  const out = await request<unknown>(path, { method: "DELETE" });
  return out.data;
}

/** Column types supported by POST /api/v1/columnCreate/:columnType (devapi). */
export const COLUMN_TYPES = [
	"shortText",
	"longText",
	"singleCollaborator",
	"multipleCollaborator",
	"singleOption",
	"multipleOptions",
	"attachment",
	"checkbox",
	"dateAndTime",
	"number",
	"phoneNumber",
	"duration",
	"time",
	"rating",
	"formula",
	"createdTime",
	"updatedTime",
	"createdBy",
	"updatedBy",
	"checkList",
	"location",
	"autoNumber",
	"email",
	"url",
	"barcode",
	"signature",
	"link",
	"lookup",
	"lookupCount",
	"aggregation",
	"button",
	"apiPush",
	"api",
	"apiData",
	"apiDataJson",
	"apiDataText",
	"apiDataMultilineText",
	"apiDataPhone",
	"apiDataNumber",
	"apiDataDate",
	"apiDataDuration",
	"ai",
  "multipleAttachment",
] as const;

export type ColumnType = (typeof COLUMN_TYPES)[number];

/** Map lowercase/common variations to valid API column types. */
const COLUMN_TYPE_ALIASES: Record<string, string> = Object.fromEntries(
  COLUMN_TYPES.map((t) => [t.toLowerCase(), t])
);
COLUMN_TYPE_ALIASES["short text"] = "shortText";
COLUMN_TYPE_ALIASES["text"] = "shortText";
COLUMN_TYPE_ALIASES["long text"] = "longText";
COLUMN_TYPE_ALIASES["single option"] = "singleOption";
COLUMN_TYPE_ALIASES["dropdown"] = "singleOption";
COLUMN_TYPE_ALIASES["drop down"] = "singleOption";
COLUMN_TYPE_ALIASES["select"] = "singleOption";
COLUMN_TYPE_ALIASES["singleselect"] = "singleOption";
COLUMN_TYPE_ALIASES["single_select"] = "singleOption";
COLUMN_TYPE_ALIASES["single-select"] = "singleOption";
COLUMN_TYPE_ALIASES["multiple options"] = "multipleOptions";
COLUMN_TYPE_ALIASES["multiselect"] = "multipleOptions";
COLUMN_TYPE_ALIASES["multi_select"] = "multipleOptions";
COLUMN_TYPE_ALIASES["multi-select"] = "multipleOptions";
COLUMN_TYPE_ALIASES["date and time"] = "dateAndTime";
COLUMN_TYPE_ALIASES["date"] = "dateAndTime";
COLUMN_TYPE_ALIASES["datefield"] = "dateAndTime";
COLUMN_TYPE_ALIASES["date_field"] = "dateAndTime";
COLUMN_TYPE_ALIASES["date-field"] = "dateAndTime";
COLUMN_TYPE_ALIASES["phone number"] = "phoneNumber";
COLUMN_TYPE_ALIASES["created time"] = "createdTime";
COLUMN_TYPE_ALIASES["updated time"] = "updatedTime";
COLUMN_TYPE_ALIASES["created by"] = "createdBy";
COLUMN_TYPE_ALIASES["updated by"] = "updatedBy";
COLUMN_TYPE_ALIASES["lookup count"] = "lookupCount";
COLUMN_TYPE_ALIASES["auto number"] = "autoNumber";
COLUMN_TYPE_ALIASES["multiline text"] = "longText";
COLUMN_TYPE_ALIASES["rollup"] = "aggregation";
COLUMN_TYPE_ALIASES["roll up"] = "aggregation";
COLUMN_TYPE_ALIASES["multipleAttachment"] = "multipleAttachment";
COLUMN_TYPE_ALIASES["multiple_attachment"] = "multipleAttachment";
COLUMN_TYPE_ALIASES["multiple attachment"] = "multipleAttachment";
COLUMN_TYPE_ALIASES["multiple-attachment"] = "multipleAttachment";
COLUMN_TYPE_ALIASES["multiple_attachment"] = "multipleAttachment";
COLUMN_TYPE_ALIASES["multiple-Attachment"] = "multipleAttachment";

export function normalizeColumnType(input: string): string {
  const trimmed = input?.trim() ?? "";
  return COLUMN_TYPE_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

/** Default typeOptions per column type (matches columnCreate.js). */
const DEFAULT_TYPE_OPTIONS: Record<string, string> = {
  shortText: "",
  longText: '{"selectRichOption":false}',
  singleCollaborator: "{}",
  multipleCollaborator: "{}",
  attachment: '{"attachmentReverse":false}',
  checkbox: '{"checkBoxIcon":"check"}',
  singleOption: "", // built from options array
  multipleOptions: "", // built from options array
  dateAndTime: '{"isDateTime":false,"isShowZone":false,"dateFormat":"DD/MM/YYYY","timeFormat":"12","selectedParms":"","relationColumnId":"","isDefaultCurrentDate":false}',
  number: '{"format":"decimal","precision":0,"negative":false,"symbol":"$","validatorName":"positive","currencyPosition":"left","separators":"1,000,000.00","abbreviation":"","showSeparator":false}',
  phoneNumber: '{"contryCode":null}',
  duration: '{"durationFormat":"h:mm"}',
  time: '{"timeFormat":"12"}',
  rating: '{"selectedRatingIcon":"md-star"}',
  formula: '{"formulaText":"","formulaTextParsed":"","format":"integer","dateFormat":"DD/MM/YYYY","isDateTime":false,"precision":0,"symbol":"$","timeFormat":"12","currencyPosition":"left","separators":"1,000,000.00","abbreviation":"","showSeparator":false}',
  createdTime: '{"formulaText":"CREATED_TIME","dateFormat":"DD/MM/YYYY","isDateTime":true,"timeFormat":"12"}',
  updatedTime: '{"formulaText":"UPDATED_TIME","dateFormat":"DD/MM/YYYY","isDateTime":true,"timeFormat":"12","isForAll":true,"columnIds":[]}',
  createdBy: "",
  updatedBy: '{"isForAll":true,"columnIds":[]}',
  checkList: '{"selectedProgressType":"text","selectedProgressTextType":"total"}',
  location: '{"durationFormat":"h:mm"}',
  autoNumber: "null",
  email: "",
  url: "",
  barcode: "",
  signature: "",
  link: "", // built from linkToTableId, linkToTableViewId
  lookup: "",
  lookupCount: "",
  aggregation: "",
  button: "",
  apiPush: "",
  api: "",
  apiData: "",
  apiDataJson: "",
  apiDataText: "",
  apiDataMultilineText: "",
  apiDataPhone: "",
  apiDataNumber: "",
  apiDataDate: "",
  apiDataDuration: "",
  ai: "",
};

export interface CreateColumnResult {
  columnId?: string;
  tableId?: string;
  name?: string;
  [key: string]: unknown;
}

/** POST /api/v1/mcp/columns — create a column (MCP API). Sends typeOptions matching columnCreate.js format. */
export async function createColumn(
  stackId: string,
  tableId: string,
  name: string,
  columnType: string,
  opts: {
    viewId?: string;
    options?: string[];
    linkToTableId?: string;
    linkToTableViewId?: string;
    timeFormat?: string;
    isTimeInclude?: boolean;
    formulaText?: string;
    /** Same-table link column id (lookup / lookupCount / aggregation). */
    linkColumnId?: string;
    /** Column id on the linked (foreign) table to read or roll up (lookup / aggregation). */
    linkedColumnId?: string;
  } = {}
): Promise<CreateColumnResult> {
  const path = `${MCP_API}/columns`;
  const normalizedType = normalizeColumnType(columnType);
  const viewId = opts.viewId ?? "";
  const body: Record<string, unknown> = {
    stackId,
    tableId,
    name: name.trim(),
    columnType: normalizedType,
    viewId,
  };

  if (normalizedType === "singleOption" || normalizedType === "multipleOptions") {
    body.options = opts.options && opts.options.length > 0 ? opts.options : [];
  }
  if (normalizedType === "link") {
    if (opts.linkToTableId) body.linkToTableId = opts.linkToTableId.trim();
    if (opts.linkToTableViewId) body.linkToTableViewId = opts.linkToTableViewId.trim();
  }
  if (normalizedType === "dateAndTime") {
    if (opts.timeFormat) body.timeFormat = opts.timeFormat;
    if (opts.isTimeInclude != null) body.isTimeInclude = opts.isTimeInclude;
  }
  if ((normalizedType === "formula" || normalizedType === "aggregation") && opts.formulaText?.trim()) {
    body.formulaText = opts.formulaText.trim();
  }

  if (
    normalizedType === "lookup" ||
    normalizedType === "lookupCount" ||
    normalizedType === "aggregation"
  ) {
    if (opts.linkToTableId) body.linkToTableId = opts.linkToTableId.trim();
    if (opts.linkColumnId) body.linkColumnId = opts.linkColumnId.trim();
    if (opts.linkedColumnId) body.linkedColumnId = opts.linkedColumnId.trim();
  }

  const defaultTypeOpts = DEFAULT_TYPE_OPTIONS[normalizedType];
  if (defaultTypeOpts !== undefined && defaultTypeOpts !== "") {
    let typeOpts = defaultTypeOpts;
    if (normalizedType === "formula" && opts.formulaText?.trim()) {
      try {
        const parsed = JSON.parse(typeOpts) as Record<string, unknown>;
        parsed.formulaText = opts.formulaText.trim();
        parsed.formulaTextParsed = opts.formulaText.trim();
        typeOpts = JSON.stringify(parsed);
      } catch {
        typeOpts = JSON.stringify({ formulaText: opts.formulaText.trim(), formulaTextParsed: opts.formulaText.trim() });
      }
    }
    body.typeOptions = typeOpts;
  }
  const out = await request<CreateColumnResult>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return out.data ?? {};
}

/** PATCH /api/v1/mcp/stacks/:stackId/tables/:tableId/columns/:columnId — update a field. */
export async function updateColumn(
  stackId: string,
  tableId: string,
  columnId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/columns/${encodeURIComponent(columnId)}`;
  const out = await request<unknown>(path, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** DELETE /api/v1/mcp/stacks/:stackId/tables/:tableId/columns/:columnId — delete a field. */
export async function deleteColumn(
  stackId: string,
  tableId: string,
  columnId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/columns/${encodeURIComponent(columnId)}`;
  const out = await request<unknown>(path, { method: "DELETE" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/tables/:tableId/rows/:recordId/comments — create a record comment. */
export async function createRecordComment(
  stackId: string,
  tableId: string,
  recordId: string,
  body: { text: string; attachment?: unknown; cellValue?: unknown }
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(recordId)}/comments`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return out.data;
}

/**
 * POST /api/v1/mcp/stacks/:stackId/dashboard-actions/:id/:action
 * Same behavior as session POST /api/v1/dashboardaction/:id/:action; stackId may be omitted in the body (taken from the URL).
 * Actions: create, update, getblocks, positionupdate, move.
 */
export async function mcpDashboardAction(
  stackId: string,
  id: string,
  action: string,
  body: Record<string, unknown> = {}
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/dashboard-actions/${encodeURIComponent(id)}/${encodeURIComponent(action)}`;
  const payload = { ...body, stackId: (body.stackId as string | undefined) ?? stackId };
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return out.data;
}

/**
 * POST /api/v1/mcp/stacks/:stackId/block-actions/:id/:action
 * Same behavior as session POST /api/v1/blockaction/:id/:action; stackId may be omitted in the body (taken from the URL).
 * Actions: create, update, duplicate, move.
 */
export async function mcpBlockAction(
  stackId: string,
  id: string,
  action: string,
  body: Record<string, unknown> = {}
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/block-actions/${encodeURIComponent(id)}/${encodeURIComponent(action)}`;
  const payload = { ...body, stackId: (body.stackId as string | undefined) ?? stackId };
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return out.data;
}

export interface AutomationTriggerInput {
  triggerType: string;
  triggerParams?: unknown;
  tableId?: string;
  description?: string;
}

export interface AutomationActionInput {
  actionType: string;
  actionParams?: unknown;
  sequence?: number;
  description?: string;
}

export interface CreateAutomationInput {
  name: string;
  description?: string;
  isTurnedOn?: boolean;
  tableId?: string;
  viewId?: string;
  trigger: AutomationTriggerInput;
  actions?: AutomationActionInput[];
}

/** GET /api/v1/mcp/stacks/:stackId/automations â€" list automations in a stack. */
export async function getAutomations(stackId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automations`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/automations â€" create automation with trigger and optional actions. */
export async function createAutomation(stackId: string, body: CreateAutomationInput): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automations`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/automations/:automationId â€" get automation details. */
export async function getAutomation(stackId: string, automationId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automations/${encodeURIComponent(automationId)}`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** PATCH /api/v1/mcp/stacks/:stackId/automations/:automationId â€" update automation metadata. */
export async function updateAutomation(
  stackId: string,
  automationId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automations/${encodeURIComponent(automationId)}`;
  const out = await request<unknown>(path, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** DELETE /api/v1/mcp/stacks/:stackId/automations/:automationId â€" delete an automation. */
export async function deleteAutomation(stackId: string, automationId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automations/${encodeURIComponent(automationId)}`;
  const out = await request<unknown>(path, { method: "DELETE" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/automation-workflows/:action â€" advanced automation workflow actions. */
export async function mcpAutomationWorkflowAction(
  stackId: string,
  action: string,
  body: Record<string, unknown> = {}
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automation-workflows/${encodeURIComponent(action)}`;
  const payload = { ...body, stackId: (body.stackId as string | undefined) ?? stackId };
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/automation-triggers/:action â€" advanced trigger actions. */
export async function mcpAutomationTriggerAction(
  stackId: string,
  action: string,
  body: Record<string, unknown> = {}
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automation-triggers/${encodeURIComponent(action)}`;
  const payload = { ...body, stackId: (body.stackId as string | undefined) ?? stackId };
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/automation-actions/:action â€" advanced action-step actions. */
export async function mcpAutomationActionAction(
  stackId: string,
  action: string,
  body: Record<string, unknown> = {}
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/automation-actions/${encodeURIComponent(action)}`;
  const payload = { ...body, stackId: (body.stackId as string | undefined) ?? stackId };
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/columns/:columnId — get a single column. */
export async function getColumn(
  stackId: string,
  tableId: string,
  columnId: string
): Promise<TableField> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/columns/${encodeURIComponent(columnId)}`;
  const out = await request<TableField>(path, { method: "GET" });
  return out.data ?? { id: columnId, name: columnId, type: "unknown" };
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/rows/:recordId/comments — list comments on a record. */
export async function getRecordComments(
  stackId: string,
  tableId: string,
  recordId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/rows/${encodeURIComponent(recordId)}/comments`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/tables/:tableId/views/:viewId — get a single view. */
export async function getView(
  stackId: string,
  tableId: string,
  viewId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

// --- Interfaces API ---

/** GET /api/v1/mcp/stacks/:stackId/interfaces — list interfaces in a stack. */
export async function listInterfaces(stackId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/interfaces — create an interface. */
export async function createInterface(
  stackId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify({ ...body, stackId }),
  });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/layouts — create a layout. */
export async function createInterfaceLayout(
  stackId: string,
  interfaceId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/layouts`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify({ ...body, stackId }),
  });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages — list pages. */
export async function listInterfacePages(
  stackId: string,
  interfaceId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages — create a page. */
export async function createInterfacePage(
  stackId: string,
  interfaceId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify({ ...body, stackId }),
  });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId — get a page. */
export async function getInterfacePage(
  stackId: string,
  interfaceId: string,
  pageId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** PATCH /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId — update a page. */
export async function updateInterfacePage(
  stackId: string,
  interfaceId: string,
  pageId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}`;
  const out = await request<unknown>(path, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** DELETE /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId — delete a page. */
export async function deleteInterfacePage(
  stackId: string,
  interfaceId: string,
  pageId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}`;
  const out = await request<unknown>(path, { method: "DELETE" });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId/components — list components. */
export async function listPageComponents(
  stackId: string,
  interfaceId: string,
  pageId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}/components`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId/components — create a component. */
export async function createPageComponent(
  stackId: string,
  interfaceId: string,
  pageId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}/components`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify({ ...body, stackId }),
  });
  return out.data;
}

/** GET /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId/components/:componentId — get a component. */
export async function getPageComponent(
  stackId: string,
  interfaceId: string,
  pageId: string,
  componentId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}/components/${encodeURIComponent(componentId)}`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** PATCH /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId/components/:componentId — update a component. */
export async function updatePageComponent(
  stackId: string,
  interfaceId: string,
  pageId: string,
  componentId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}/components/${encodeURIComponent(componentId)}`;
  const out = await request<unknown>(path, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
  return out.data;
}

/** DELETE /api/v1/mcp/stacks/:stackId/interfaces/:interfaceId/pages/:pageId/components/:componentId — delete a component. */
export async function deletePageComponent(
  stackId: string,
  interfaceId: string,
  pageId: string,
  componentId: string
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/interfaces/${encodeURIComponent(interfaceId)}/pages/${encodeURIComponent(pageId)}/components/${encodeURIComponent(componentId)}`;
  const out = await request<unknown>(path, { method: "DELETE" });
  return out.data;
}

// --- Apps API ---

/** GET /api/v1/mcp/stacks/:stackId/apps — list apps in a stack. */
export async function listApps(stackId: string): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/apps`;
  const out = await request<unknown>(path, { method: "GET" });
  return out.data;
}

/** POST /api/v1/mcp/stacks/:stackId/apps — create an app. */
export async function createApp(
  stackId: string,
  body: Record<string, unknown>
): Promise<unknown> {
  const path = `${MCP_API}/stacks/${encodeURIComponent(stackId)}/apps`;
  const out = await request<unknown>(path, {
    method: "POST",
    body: JSON.stringify({ ...body, stackId }),
  });
  return out.data;
}
