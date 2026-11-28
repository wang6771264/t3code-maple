/**
 * ZenTao writes bug bodies and comments as HTML from its rich-text editor. This converts the
 * subset that editor emits — paragraphs, spans, images, links, lists, tables, emphasis and code
 * — to markdown, unwrapping the rest. Relative image and link targets resolve against the site
 * origin, so exported markdown keeps pointing at the instance.
 */
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";

export interface HtmlNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: ReadonlyArray<HtmlNode | string>;
}

/** The parse-time form: children and attributes are still being filled in. */
interface Builder {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: Array<HtmlNode | string>;
}

const VOID = new Set(["br", "img", "hr", "input", "meta", "link"]);
const SKIP = new Set(["script", "style", "head", "title"]);

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ldquo: "\u201c",
  rdquo: "\u201d",
  lsquo: "\u2018",
  rsquo: "\u2019",
  // Code points, not literals: product copy forbids em dashes.
  mdash: String.fromCodePoint(0x2014),
  ndash: String.fromCodePoint(0x2013),
  hellip: "\u2026",
  middot: "\u00b7",
};

const decodeEntities = (text: string): string =>
  text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/gu, (entity, body: string) => {
    if (body.startsWith("#")) {
      const code = /^#x/i.test(body)
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isSafeInteger(code) ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[body.toLowerCase()] ?? entity;
  });

const ATTRIBUTES = /\s([a-zA-Z-]+)(?:="([^"]*)"|='([^']*)')/gu;

function parse(html: string): ReadonlyArray<HtmlNode | string> {
  const top: Builder = { tag: "", attrs: {}, children: [] };
  const stack: Builder[] = [top];
  for (const token of html.matchAll(/<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9-]*[^>]*>|[^<]+/gu)) {
    const match = token[0];
    const frame = stack[stack.length - 1]!;
    if (match.startsWith("<!--")) continue;
    if (match.startsWith("</")) {
      const name = match.slice(2, -1).trim().toLowerCase();
      // Close the element and anything left open inside it; a stray close tag is ignored.
      const open = stack.findLastIndex((entry) => entry.tag === name);
      if (open > 0) stack.length = open;
      continue;
    }
    if (match.startsWith("<")) {
      const name = /^<([a-zA-Z0-9-]+)/u.exec(match)?.[1]?.toLowerCase() ?? "";
      if (name === "" || SKIP.has(name)) continue;
      const attrs: Record<string, string> = {};
      for (const attribute of match.matchAll(ATTRIBUTES)) {
        const [, key, double, single] = attribute;
        if (key === undefined) continue;
        attrs[key.toLowerCase()] = (double ?? single ?? "").trim();
      }
      const node: Builder = { tag: name, attrs, children: [] };
      frame.children.push(node);
      if (!VOID.has(name)) stack.push(node);
      continue;
    }
    frame.children.push(decodeEntities(match));
  }
  return top.children;
}

const textOf = (node: HtmlNode): string =>
  node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");

const absolute = (href: string, origin: string): string => {
  const value = href.trim();
  if (value === "") return "";
  if (/^[a-z][a-z0-9+.-]*:/iu.test(value) || value.startsWith("//") || value.startsWith("#")) {
    return value;
  }
  return `${origin}${value.startsWith("/") ? "" : "/"}${value}`;
};

const image = (node: HtmlNode, origin: string): string => {
  const src = absolute(node.attrs.src ?? "", origin);
  return src === "" ? "" : `![${(node.attrs.alt ?? "").trim()}](${src})`;
};

const inline = (children: ReadonlyArray<HtmlNode | string>, origin: string): string => {
  let out = "";
  let afterImage = false;
  for (const child of children) {
    let text: string;
    if (typeof child === "string") {
      text = child;
    } else {
      const inner = inline(child.children, origin);
      switch (child.tag) {
        case "br":
          text = "\n";
          break;
        case "img":
          text = image(child, origin);
          break;
        case "a": {
          const label = inner.trim();
          const href = absolute(child.attrs.href ?? "", origin);
          text = href === "" ? label : `[${label || href}](${href})`;
          break;
        }
        case "strong":
        case "b":
          text = inner.trim() === "" ? "" : `**${inner}**`;
          break;
        case "em":
        case "i":
          text = inner.trim() === "" ? "" : `*${inner}*`;
          break;
        case "del":
        case "s":
        case "strike":
          text = inner.trim() === "" ? "" : `~~${inner}~~`;
          break;
        case "code":
          text = inner.trim() === "" ? "" : `\`${inner.replaceAll("`", "'")}\``;
          break;
        case "script":
        case "style":
          text = "";
          break;
        default:
          text = inner;
      }
    }
    if (text === "") continue;
    // Adjacent screenshots read as one image when glued together; keep one space.
    if (afterImage && !text.startsWith("\n") && !out.endsWith(" ")) out += " ";
    out += text;
    afterImage = typeof child !== "string" && child.tag === "img";
  }
  return out;
};

const list = (node: HtmlNode, origin: string, ordered: boolean, depth: number): string => {
  const lines: string[] = [];
  let index = 0;
  for (const child of node.children) {
    if (typeof child === "string") continue;
    if (child.tag === "li") {
      index += 1;
      const nested = child.children.filter(
        (entry) => typeof entry !== "string" && (entry.tag === "ul" || entry.tag === "ol"),
      ) as HtmlNode[];
      const text = inline(
        child.children.filter(
          (entry) => typeof entry === "string" || (entry.tag !== "ul" && entry.tag !== "ol"),
        ),
        origin,
      ).trim();
      if (text !== "") lines.push(`${"  ".repeat(depth)}${ordered ? `${index}. ` : "- "}${text}`);
      for (const entry of nested) {
        lines.push(list(entry, origin, entry.tag === "ol", depth + 1));
      }
      continue;
    }
    lines.push(list(child, origin, ordered, depth));
  }
  return lines.filter((line) => line !== "").join("\n");
};

const table = (node: HtmlNode, origin: string): string => {
  const rows: string[][] = [];
  for (const section of node.children) {
    if (typeof section === "string") continue;
    for (const row of section.tag === "tr" ? [section] : section.children) {
      if (typeof row === "string" || row.tag !== "tr") continue;
      rows.push(
        row.children
          .filter((cell) => typeof cell !== "string")
          .map((cell) => inline(cell.children, origin).replaceAll(/\s+/gu, " ").trim()),
      );
    }
  }
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const padded = rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")]);
  const [head, ...body] = padded;
  return [
    `| ${head!.join(" | ")} |`,
    `| ${Array<string>(width).fill("---").join(" | ")} |`,
    ...body.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
};

const block = (node: HtmlNode, origin: string): string => {
  switch (node.tag) {
    case "p":
    case "div":
      return inline(node.children, origin).trim();
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return `${"#".repeat(Number(node.tag.slice(1)))} ${inline(node.children, origin).trim()}`;
    case "pre":
      return `\`\`\`\n${textOf(node).trim()}\n\`\`\``;
    case "ul":
    case "ol":
      return list(node, origin, node.tag === "ol", 0);
    case "table":
      return table(node, origin);
    case "blockquote": {
      const inner = render(node.children, origin);
      return inner
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    }
    case "hr":
      return "---";
    case "img":
      return image(node, origin);
    case "script":
    case "style":
    case "head":
      return "";
    default:
      return render(node.children, origin);
  }
};

function render(children: ReadonlyArray<HtmlNode | string>, origin: string): string {
  return children
    .map((child) => {
      const text = typeof child === "string" ? child.trim() : block(child, origin);
      return text;
    })
    .filter((text) => text !== "")
    .join("\n\n");
}

/** Convert one HTML fragment, as the ZenTao editor writes it, to markdown blocks. */
export function htmlToMarkdown(html: string, origin: string): string {
  return render(parse(html), origin)
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();
}

/** ZenTao writes action times in the server's zone with none named; read as UTC otherwise. */
export function iso(value: string, offsetMs = 0): string {
  const trimmed = value.trim();
  if (trimmed === "") return trimmed;
  const spelled = trimmed.replace(" ", "T");
  const naive = !/([zZ]|[+-]\d{2}:?\d{2})$/u.test(spelled);
  const zone = naive ? `${spelled}Z` : spelled;
  return Option.match(DateTime.make(zone), {
    onNone: () => trimmed,
    onSome: (instant) =>
      DateTime.formatIso(
        naive && offsetMs !== 0
          ? DateTime.subtractDuration(instant, Duration.millis(offsetMs))
          : instant,
      ),
  });
}
