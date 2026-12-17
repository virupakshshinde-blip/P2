// Data-quality summary: how far to trust the elevation behind a design, in one place.
import { ageWarning, LidarInfo } from './lidarDate';
import { QL_RMSE } from './uncertainty';

export type Level = 'ok' | 'warn' | 'bad';
export interface QualityItem { label: string; value: string; level: Level; note?: string }
export interface Quality { rating: 'Good' | 'Fair' | 'Poor'; items: QualityItem[]; advice: string }

export interface QualityInput {
  source: 'sample' | '3dep' | 'hrdem' | 'eu' | 'global' | 'survey' | 'upload';
  lidar: LidarInfo | null;
  inUs: boolean; // field centre inside 3DEP coverage
  cell: number; // m
  gapShare: number; // share of field cells with no elevation, 0..1
  rmse: number; // vertical error used for the band, m
  band: { cutP05: number; cutP95: number; cutMean: number } | null;
  fmtDepth: (m: number) => string; // "0.33 ft"
  fmtVol: (m3: number) => string;
  volUnit: string;
  today?: Date;
}

export function dataQuality(q: QualityInput): Quality {
  const items: QualityItem[] = [];
  const src = {
    sample: 'USGS 3DEP lidar (built-in sample)', '3dep': 'USGS 3DEP lidar', hrdem: 'NRCan HRDEM lidar (Canada)', eu: 'National lidar (Europe)', upload: 'Your own elevation file',
    global: 'Worldwide terrain, not lidar', survey: 'Your survey points',
  }[q.source];
  const fellBack = q.source === 'global' && q.inUs;
  items.push({
    label: 'Source', value: src, level: q.source === 'global' ? 'bad' : 'ok',
    note: fellBack ? 'The USGS lidar server did not answer, so TerraGrade used rough terrain instead. Draw the field again later to get lidar.'
      : q.source === 'global' ? 'No public lidar here. Heights are good to a few metres: fine to look at, not to price dirt. Load a drone or survey DEM (Survey points panel) for real numbers.' : undefined,
  });

  if (q.source === '3dep' || q.source === 'sample') {
    const age = ageWarning(q.lidar, q.today);
    items.push({
      label: 'Flown', value: q.lidar?.collectEnd ? `${q.lidar.collectStart} to ${q.lidar.collectEnd} (${age.years.toFixed(1)} yr old)` : 'unknown',
      level: age.level === 'ok' ? 'ok' : age.level === 'old' ? 'warn' : 'bad', note: age.level === 'ok' ? undefined : age.message,
    });
    const ql = q.lidar?.quality ?? 'Unknown';
    const r = QL_RMSE[ql] ?? QL_RMSE.Unknown;
    items.push({ label: 'Accuracy class', value: `${ql} · about ±${q.fmtDepth(r)} vertical`, level: ql === 'QL 0' || ql === 'QL 1' ? 'ok' : ql === 'QL 2' ? 'ok' : 'warn',
      note: ql === 'Unknown' || ql === 'QL 3' ? 'Lower-grade lidar: small cuts and fills are within its error.' : undefined });
  } else if (q.source === 'hrdem' || q.source === 'eu') {
    items.push({ label: 'Flown', value: 'varies by project (not read here)', level: 'warn', note: q.source === 'eu' ? 'Check the national mapping portal for the flight year.' : 'Check the CanElevation index for the flight year.' });
  } else if (q.source === 'upload') {
    items.push({ label: 'Accuracy class', value: q.cell >= 10 ? `satellite DEM · about ±${q.fmtDepth(q.rmse)}` : `about ±${q.fmtDepth(q.rmse)} (set from the cell size)`, level: q.cell >= 10 ? 'bad' : 'ok', note: 'A drone DEM with ground control is usually about ±5 cm; a satellite DEM is metres.' });
  } else if (q.source === 'survey') {
    items.push({ label: 'Accuracy class', value: `survey · ±${q.fmtDepth(q.rmse)}`, level: 'ok' });
  }

  items.push({ label: 'Grid', value: `${+q.cell.toFixed(2)} m cells`, level: q.cell <= 3 ? 'ok' : q.cell <= 10 ? 'warn' : 'bad',
    note: q.cell > 3 ? 'Coarse cells smooth out small rises and dips; volumes are less exact.' : undefined });

  const gap = q.gapShare * 100;
  items.push({ label: 'Gaps', value: gap < 0.05 ? 'none' : `${gap.toFixed(1)}% of the field has no height`, level: gap < 2 ? 'ok' : gap < 10 ? 'warn' : 'bad',
    note: gap >= 2 ? 'Water, buildings or missing tiles. Volumes skip those cells.' : undefined });

  if (q.band && q.band.cutMean > 0) {
    const half = (q.band.cutP95 - q.band.cutP05) / 2, pct = (half / q.band.cutMean) * 100;
    items.push({ label: 'Yardage error', value: `cut ±${pct.toFixed(0)}% (${q.fmtVol(q.band.cutP05)}–${q.fmtVol(q.band.cutP95)} ${q.volUnit})`,
      level: pct <= 10 ? 'ok' : pct <= 25 ? 'warn' : 'bad', note: `90% range from ${q.fmtDepth(q.rmse)} of height error.` });
  }

  const bad = items.some((i) => i.level === 'bad'), warn = items.some((i) => i.level === 'warn');
  const rating = bad ? 'Poor' : warn ? 'Fair' : 'Good';
  const advice = rating === 'Good' ? 'Good enough to plan and price this job. Check a few spots with a survey before grading.'
    : rating === 'Fair' ? 'Usable for planning. Spot-check with a survey before you quote the job.'
    : 'Treat the numbers as a rough look only. Import a survey before planning dirt work.';
  return { rating, items, advice };
}
