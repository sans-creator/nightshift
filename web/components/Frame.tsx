import Link from "next/link";
import type { NightCard } from "../lib/charts";
import { evidenceUrl } from "../lib/charts";
import { NIGHTSHIFT_REPO } from "../lib/format";
import { Sparkline } from "./Charts";

export function TopNav({ links }: { links: ReadonlyArray<{ id: string; label: string }> }) {
  return (
    <header className="topnav">
      <a className="skip-link" href="#main">Skip to content</a>
      <div className="wrap">
        <Link href="/" className="brand"><span className="brand-mark" aria-hidden="true" /> <span>night shift</span></Link>
        <nav aria-label="Sections">
          <ul>
            {links.map((link) => <li key={link.id}><a href={`#${link.id}`}>{link.label}</a></li>)}
          </ul>
        </nav>
      </div>
    </header>
  );
}

export function NightCards({ cards, current }: { cards: readonly NightCard[]; current?: string }) {
  return (
    <ul className="nights">
      {cards.map((card) => (
        <li key={card.slug}>
          <Link href={`/nights/${card.slug}/`} className={`card night-card${card.slug === current ? " current" : ""}`} aria-current={card.slug === current ? "page" : undefined}>
            <span className="meta"><span className="mono">{card.slug}</span><span className="num">{card.duration}</span></span>
            <span className="date">{card.date}</span>
            <p>{card.headline}</p>
            <Sparkline values={card.activity} label={`Activity per 10 minutes, peak ${Math.max(0, ...card.activity)} events`} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function Footer() {
  return (
    <footer className="footer">
      <div className="wrap">
        <p>Built with Tirion · runs on Omega · gated by SonarQube Cloud</p>
        <nav aria-label="Project links">
          <a href={NIGHTSHIFT_REPO} target="_blank" rel="noopener noreferrer">Repository<span className="sr"> (opens in a new tab)</span></a>
          <a href={evidenceUrl(undefined)} target="_blank" rel="noopener noreferrer">Evidence<span className="sr"> (opens in a new tab)</span></a>
        </nav>
      </div>
    </footer>
  );
}
