import { notFound } from "next/navigation";
import { NightReport } from "../../../components/NightReport";
import { findNight, loadNights } from "../../../lib/nights";

export const dynamicParams = false;

export function generateStaticParams() {
  return loadNights().map((night) => ({ slug: night.slug }));
}

export default async function NightPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const nights = loadNights();
  const night = findNight(nights, slug);
  if (!night) notFound();
  return <NightReport summary={night.summary} nights={nights} slug={night.slug} />;
}
