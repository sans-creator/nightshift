import { NightReport } from "../components/NightReport";
import { homeNight, loadNights } from "../lib/nights";

/** Home: the latest full night, with cards for the others. */
export default function Page() {
  const nights = loadNights();
  const latest = homeNight(nights);
  return latest ? <NightReport summary={latest.summary} nights={nights} slug={latest.slug} overview /> : null;
}
