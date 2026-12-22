/** Who a demo line is about; the label is the first column. */
export type Speaker = "night" | "scout" | "upgrade" | "tirion" | "sonar" | "pr" | "needs-you" | "failed";

const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";

const COLORS: Record<Speaker, string> = {
  night: "\u001b[90m",
  scout: "\u001b[36m",
  upgrade: "\u001b[34m",
  tirion: "\u001b[35m",
  sonar: "\u001b[33m",
  pr: "\u001b[32m",
  "needs-you": "\u001b[93m",
  failed: "\u001b[31m",
};

const BANNER_COLOR = "\u001b[1;97;42m";
const LABEL_WIDTH = 10;

export interface Printer {
  say(speaker: Speaker, text: string): void;
  /** A line nobody can miss on camera. */
  banner(text: string): void;
}

export function createPrinter(write: (text: string) => void, color: boolean): Printer {
  const paint = (code: string, text: string): string => (color ? `${code}${text}${RESET}` : text);
  return {
    say(speaker, text) {
      write(`${paint(`${BOLD}${COLORS[speaker]}`, speaker.padEnd(LABEL_WIDTH))}${text}\n`);
    },
    banner(text) {
      const rule = "=".repeat(text.length + 4);
      write(`\n${paint(BANNER_COLOR, rule)}\n${paint(BANNER_COLOR, `  ${text}  `)}\n${paint(BANNER_COLOR, rule)}\n\n`);
    },
  };
}

/** Colors only for a terminal, and never when NO_COLOR is set (https://no-color.org). */
export function wantsColor(env: NodeJS.ProcessEnv, isTty: boolean): boolean {
  return isTty && (env["NO_COLOR"] ?? "") === "";
}
