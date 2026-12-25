import type { Evidence } from "../contracts.ts";
import { changedLines } from "../diff/anchor.ts";
import type { FileDiff } from "../diff/parser.ts";
import type { EvidenceStore } from "../evidence/store.ts";

/** Untrusted text sits between two markers that its author cannot know in advance. */
export function untrusted(body: string, nonce = newNonce()): string {
  // Within one review the marker repeats, so that prompts can share a cached beginning. A model that was steered
  // could copy it into its reply, which is why it is taken out of everything it encloses.
  return `<untrusted-${nonce}>\n${body.replaceAll(nonce, "\u25A1")}\n</untrusted-${nonce}>`;
}

const newNonce = (): string => crypto.randomUUID().slice(0, 13);

const attribute = (value: string): string => value.replace(/["<>\n\r]/g, "\u25A1");

export class EvidenceRenderer {
  private readonly nonce = newNonce();
  private readonly added = new Map<string, ReadonlySet<number>>();
  private readonly removed = new Map<string, ReadonlySet<number>>();

  constructor(
    private readonly store: EvidenceStore,
    files: FileDiff[],
  ) {
    for (const f of files) {
      this.added.set(f.newPath, new Set(changedLines(f, "RIGHT").keys()));
      this.removed.set(f.oldPath, new Set(changedLines(f, "LEFT").keys()));
    }
  }

  /** Marks a block as untrusted, with one marker for the whole review. */
  untrusted = (body: string): string => untrusted(body, this.nonce);

  render(items: Evidence[]): string {
    return items.map((e) => this.item(e)).join("\n\n");
  }

  private item(e: Evidence): string {
    const marked = (e.revision === "head" ? this.added : this.removed).get(e.path);
    const sign = e.revision === "head" ? "+" : "-";
    const lines = this.store
      .display(e.content)
      // Source must not end this item or begin another one. A type such as Partial<Evidence> does neither.
      .replace(/<(\/(?=evidence)|(?=evidence(?:\s|$)))/gi, "<$1 ")
      .split("\n")
      .map((text, i) => {
        const n = e.startLine + i;
        return `${String(n).padStart(5)} ${marked?.has(n) ? sign : " "} | ${text}`;
      });
    const head = `<evidence id="${e.id}" kind="${e.kind}" revision="${e.revision}" path="${attribute(e.path)}" symbol="${attribute(e.symbol)}" lines="${e.startLine}-${e.endLine}">`;
    return `${head}\n${lines.join("\n")}\n</evidence>`;
  }
}
