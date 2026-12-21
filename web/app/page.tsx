import { NightReport } from "../components/NightReport";
import { loadNights } from "../lib/nights";

/** Home: the latest night, with cards for the others. */
export default function Page() {
  const nights = loadNights();
  const latest = nights[0];
  return latest ? <NightReport summary={latest.summary} nights={nights} slug={latest.slug} overview /> : null;
}
