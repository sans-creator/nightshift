import type { Metadata } from "next";
import { Footer, NightCards, TopNav } from "../../components/Frame";
import { Label } from "../../components/Sections";
import { nightCard } from "../../lib/charts";
import { loadNights } from "../../lib/nights";

export const metadata: Metadata = { title: "Dependency Night Shift · nights" };

/** Every archived night with a summary, newest first. */
export default function NightsPage() {
  const nights = loadNights();
  return (
    <div className="page">
      <TopNav links={[{ id: "nights", label: "nights" }]} />
      <main id="main" className="wrap">
        <section id="nights" className="section hero" aria-labelledby="nights-label">
          <Label id="nights" count={nights.length}>nights.</Label>
          <p className="lede">Each card is one unattended night, built from its own evidence/&lt;night&gt;/summary.json.</p>
          <NightCards cards={nights.map((night) => nightCard(night.slug, night.summary))} />
        </section>
      </main>
      <Footer />
    </div>
  );
}
