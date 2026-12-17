// QR codes for job links (drawn on screen and in the cut sheet PDF), or null when the text is too long for one.
import qrcode from 'qrcode-generator';

export function qrMatrix(text: string): boolean[][] | null {
  try {
    const q = qrcode(0, 'L');
    q.addData(text, 'Byte');
    q.make();
    const n = q.getModuleCount();
    return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
  } catch {
    return null; // longer than the biggest QR code holds
  }
}

/** One SVG path for the dark modules, in module units (add a 4-module quiet zone around it). */
export function qrPath(m: boolean[][]): string {
  let d = '';
  m.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) {
      if (!row[c]) continue;
      let e = c;
      while (e + 1 < row.length && row[e + 1]) e++;
      d += `M${c} ${r}h${e - c + 1}v1h${-(e - c + 1)}z`;
      c = e;
    }
  });
  return d;
}
