import { tr, formats } from "./i18n";
import { endpoint, quickHost, type ConnectionMode, type Host } from "./model";

export type View = "search" | "all" | "favorites" | "history" | "known" | "groups" | "keys";

export const viewTitles: Record<View, string> = {
  get search() {
    return tr("Поиск");
  },
  get all() {
    return tr("Все хосты");
  },
  get favorites() {
    return tr("Избранное");
  },
  get history() {
    return tr("История");
  },
  get known() {
    return tr("Известные хосты");
  },
  get groups() {
    return tr("Группы");
  },
  get keys() {
    return tr("Ключи");
  },
};

export type HostIndex = ReturnType<typeof indexHosts>;
type Document = HostIndex[number];
export const byName = (a: string, b: string) => formats().names.compare(a, b);
export const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/ё/g, "е");
const en = "qwertyuiop[]asdfghjkl;'zxcvbnm,.";
const ru = "йцукенгшщзхъфывапролджэячсмитьбю";
const otherLayout = new Map([...(en + ru)].map((s, i) => [s, (ru + en)[i]!]));
export function alternate(text: string) {
  return text.length >= 2 && /[a-zа-я]/.test(text)
    ? [...text].map((s) => otherLayout.get(s) ?? s).join("")
    : text;
}

// Never index passwords, private key paths, fingerprints, or terminal output.
export function indexHosts(hosts: Host[], systemName?: (host: Host) => string) {
  return hosts.map((host) => {
    const name = fold(host.label);
    const group = fold(host.group);
    const tags = fold(host.tags || "")
      .split(/[,;]+/)
      .map((x) => x.trim().replace(/^#/, ""))
      .filter(Boolean);
    const address = fold(host.host);
    const user = fold(host.username);
    const full = fold(endpoint(host));
    const words = name.split(/[^\p{L}\d]+/u).filter(Boolean);
    return {
      host,
      os: fold(systemName?.(host) ?? ""),
      name,
      group,
      tags,
      address,
      user,
      full,
      port: String(host.port),
      words,
      initials: words.map((x) => x[0]).join(""),
    };
  });
}

type Field = "name" | "group" | "user" | "tag" | "port" | "is" | "host" | "os" | "any";
type Token = { field: Field; value: string; alt: string; negate: boolean; phrase: boolean };
const aliases: Record<string, Field> = {
  os: "os",
  ос: "os",
  group: "group",
  группа: "group",
  tag: "tag",
  тег: "tag",
  user: "user",
  логин: "user",
  port: "port",
  порт: "port",
  host: "host",
  ip: "host",
  адрес: "host",
  name: "name",
  имя: "name",
  is: "is",
};
function tokens(query: string): Token[] {
  const parts = fold(query).match(/(?:[^\s"]+|"[^"]*"?)+/g) ?? [];
  return parts.map((item) => {
    const negate = item.startsWith("-") && item.length > 1;
    let text = negate ? item.slice(1) : item;
    const phrase = text.includes('"');
    text = text.replaceAll('"', "");
    const prefix = text.match(/^([a-zа-я]+):(.*)$/u);
    let field: Field = "any";
    if (prefix && Object.hasOwn(aliases, prefix[1]!)) {
      field = aliases[prefix[1]!]!;
      text = prefix[2]!;
    } else if (text.startsWith("#")) {
      field = "tag";
      text = text.slice(1);
    } else if (text.startsWith("@")) {
      field = "user";
      text = text.slice(1);
    } else if (/^:[\d?*]+$/.test(text)) {
      field = "port";
      text = text.slice(1);
    }
    return {
      field,
      value: text,
      alt: phrase || /[?*]/.test(text) ? text : alternate(text),
      negate,
      phrase,
    };
  });
}
export type SearchSpec = {
  text: string;
  mode: ConnectionMode;
  explicit: boolean;
  direct: Host | null;
  error: string;
  commands: boolean;
  terms: Token[];
};
export function parseQuery(raw: string, fallback: ConnectionMode = "shell"): SearchSpec {
  const q = raw.trim();
  const command = q.startsWith(">");
  const prefix = raw.trimStart().match(/^(ssh|sftp)(?:\s+|:\/\/)([\s\S]*)$/i);
  let text = command ? q.slice(1).trim() : (prefix?.[2]?.trim() ?? q);
  const mode = prefix ? (prefix[1]!.toLowerCase() === "sftp" ? "files" : "shell") : fallback;
  let error = prefix && !text ? tr("Укажите адрес сервера после {0}", protocol(mode)) : "";
  let direct: Host | null = null;
  if (prefix) {
    const portArgs = /^-p\s*(\d+)\s+(\S+)$/i.exec(text);
    const trailing = /^(\S+)\s+-p\s*(\d+)$/i.exec(text);
    if (portArgs) text = portArgs[2] + ":" + portArgs[1];
    if (trailing) text = trailing[1] + ":" + trailing[2];
  }
  const terms = tokens(text);
  const simple =
    terms.length === 1 &&
    terms[0]?.field === "any" &&
    !terms[0].negate &&
    !terms[0].phrase &&
    !/[?*]/.test(text);
  if (!command && text && (prefix || simple)) {
    try {
      const host = quickHost(text);
      if (
        !/^[\p{L}\p{N}:._-]+$/u.test(host.host) ||
        host.host.startsWith("-") ||
        host.username.startsWith("-") ||
        /[\p{Cc}\p{Cf}]/u.test(host.username)
      )
        throw Error(tr("Укажите адрес в формате user@host:port"));
      direct = host;
    } catch (e) {
      if (prefix || (simple && /[@:]/.test(text))) error = e instanceof Error ? e.message : String(e);
    }
  }
  return { text, mode, direct, terms, explicit: !!prefix, commands: command, error };
}

// '*' spans zero or more characters, '?' spans one. Compare the entire
// field without translating user input into a regular expression.
function wildcard(value: string, pattern: string) {
  let i = 0,
    j = 0,
    star = -1,
    resume = 0;
  while (i < value.length) {
    if (pattern[j] === "*") {
      star = j++;
      resume = i;
    } else if (pattern[j] === "?" || pattern[j] === value[i]) {
      i++;
      j++;
    } else if (star !== -1) {
      j = star + 1;
      i = ++resume;
    } else return false;
  }
  while (pattern[j] === "*") j++;
  return j === pattern.length;
}

// Abbreviations apply to labels only. Addresses allow substrings and explicit
// wildcards but no fuzzy matching of numeric digits.
function matchText(value: string, term: string) {
  if (value === term) return 100;
  if (!value || !term) return 0;
  if (/[?*]/.test(term)) return wildcard(value, term) ? 76 : 0;
  const i = value.indexOf(term);
  if (i < 0) return 0;
  if (i === 0) return 82;
  return /[\s.@\-_/]/.test(value[i - 1]!) ? 72 : 54;
}
function abbreviation(name: string, needle: string) {
  if (
    needle.length < 3 ||
    needle.length > 32 ||
    needle.length >= name.length ||
    !(/^[\p{L}\d]+$/u.test(needle) && /\p{L}/u.test(needle))
  )
    return 0;
  let at = -1;
  let gap = 0;
  for (const c of needle) {
    const next = name.indexOf(c, at + 1);
    if (next < 0) return 0;
    if (at >= 0) gap += next - at - 1;
    at = next;
  }
  return gap <= needle.length * 3 ? Math.max(4, 28 - gap) : 0;
}
function score(doc: Document, field: Field, t: string, strict: boolean) {
  switch (field) {
    case "os":
      return t ? matchText(doc.os, t) : Number(!!doc.os);
    case "group":
      return t ? matchText(doc.group, t) : Number(!!doc.group);
    case "user":
      return t ? matchText(doc.user, t) : Number(!!doc.user);
    case "tag":
      return t ? Math.max(0, ...doc.tags.map((tag) => matchText(tag, t))) : Number(doc.tags.length > 0);
    case "port":
      return wildcard(doc.port, t) ? 100 : 0;
    case "host":
      return t ? matchText(doc.address, t) : Number(!!doc.address);
    case "name":
      return t ? matchText(doc.name, t) : Number(!!doc.name);
    case "is": {
      switch (t) {
        case "star":
        case "favorite":
        case "избранное":
          return doc.host.favorite ? 90 : 0;
        case "key":
        case "ключ":
          return doc.host.keyId || doc.host.keyPath || doc.host.embeddedKey || doc.host.needsKeySelection
            ? 90
            : 0;
        case "password":
        case "пароль":
          return !doc.host.keyPath && !doc.host.keyId && doc.host.hasSecret ? 90 : 0;
        default:
          return 0;
      }
    }
    case "any": {
      const name = matchText(doc.name, t);
      const full = matchText(doc.full, t);
      const address = matchText(doc.address, t);
      if (name === 100) return 160;
      if (full === 100 || address === 100) return 152;
      const best = Math.max(
        name * 1.38,
        full * 1.18,
        address * 1.24,
        matchText(doc.user, t) * 0.9,
        t.length >= 3 ? matchText(doc.os, t) * 0.82 : 0,
        doc.port === t ? 68 : 0,
        matchText(doc.group, t) * 0.87,
        ...doc.tags.map((tag) => matchText(tag, t) * 0.88),
      );
      if (best || strict) return best;
      if (t.length > 1 && doc.initials.startsWith(t)) return 48;
      return abbreviation(doc.name, t);
    }
  }
}
export function directMatch(host: Host, target: Host) {
  return (
    host.host.toLowerCase() === target.host.toLowerCase() &&
    host.port === target.port &&
    (!target.username || host.username === target.username)
  );
}
export function ranked(index: HostIndex, spec: SearchSpec, recent: string[] = []): Host[] {
  const recency = new Map(recent.map((id, i) => [id, i]));
  const results: { host: Host; rank: number; order: number }[] = [];
  const { terms, direct } = spec;
  if (spec.commands || spec.error) return [];
  const addressOnly = spec.explicit || (!!direct && (direct.username !== "" || /:\d+$/.test(spec.text)));
  const completeIp =
    !!direct && (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(spec.text) || spec.text.startsWith("["));
  const exact = fold(spec.text);
  for (const doc of index) {
    const host = doc.host;
    let rank = 0;
    if (addressOnly && direct) {
      if (!directMatch(host, direct)) continue;
      rank = 170;
    } else if (completeIp && direct) {
      if (doc.address !== direct.host.toLowerCase()) continue;
      rank = host.port === 22 ? 170 : 160;
    } else {
      for (const token of terms) {
        const { field, value, alt, negate, phrase } = token;
        let hit = score(doc, field, value, phrase);
        if (!negate && !hit && value !== alt) hit = score(doc, field, alt, true) * 0.63;
        if (negate ? hit > 0 : !hit) {
          rank = -1;
          break;
        }
        if (!negate) rank += hit;
      }
      if (rank < 0) continue;
      if (exact && doc.name === exact) rank += 80;
    }
    const position = recency.get(host.id);
    // Recency and favorites are tie-breakers for matching. With no query the
    // same order produces stable sections for the launcher.
    const order = (host.favorite ? 0 : 10000) + (position ?? 5000);
    results.push({ host, rank, order });
  }
  return results
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        a.order - b.order ||
        byName(a.host.label, b.host.label) ||
        byName(a.host.host, b.host.host),
    )
    .map((x) => x.host);
}
export function toggleMode(mode: ConnectionMode): ConnectionMode {
  return mode === "shell" ? "files" : "shell";
}
export function protocol(mode: ConnectionMode) {
  return mode === "shell" ? "SSH" : "SFTP";
}
