/** Cuts streamed text into pieces that can be spoken as soon as they are complete. */

const MIN_PIECE = 12;
/** A long first clause may start at a comma, so the caller hears something sooner. */
const COMMA_AFTER = 45;

export class SentenceSplitter {
  private text = "";

  push(delta: string): string[] {
    this.text += delta;
    const pieces: string[] = [];
    for (let end; (end = this.nextEnd()) > 0; ) {
      pieces.push(this.text.slice(0, end));
      this.text = this.text.slice(end);
    }
    return pieces;
  }

  rest(): string {
    const text = this.text;
    this.text = "";
    return text;
  }

  private nextEnd(): number {
    for (let i = 0; i < this.text.length; i++) {
      const c = this.text[i];
      const next = this.text[i + 1];
      if (c === "\n") {
        if (this.text.slice(0, i).trim()) return i + 1;
        continue;
      }
      // Wait for the space after the mark, so "10.30" or "?!" is never cut.
      if (next === undefined || !/\s/.test(next)) continue;
      if (i + 1 < MIN_PIECE) continue;
      if ("।?!".includes(c)) return i + 1;
      if (c === "." && !/\b(?:Dr|Mr|Mrs|Ms|St|No)$/i.test(this.text.slice(0, i))) return i + 1;
      if (c === "," && i + 1 >= COMMA_AFTER) return i + 1;
    }
    return 0;
  }
}

/** Removes what must not be read aloud. Returns "" when nothing speakable is left. */
export function toSpeech(text: string): string {
  const clean = text
    .replace(/[*_`#>]+/g, " ")
    .replace(/^\s*(?:[-•]|\d+[.)])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(clean) ? clean : "";
}
