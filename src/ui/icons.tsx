// Small line icons for the tool rail and buttons (24 px grid, drawn for P2).
const PATHS = {
  field: 'M4 7l6-3 10 3-2 12-12 1z',
  draw: 'M4 20l4-1 11-11-3-3L5 16zM14 6l3 3M4 20h6',
  plane: 'M3 15l9-5 9 5-9 5zM3 11l9-5 9 5',
  split: 'M4 5h16v14H4zM9 5l6 14',
  stakes: 'M7 3v18M7 4h8l-2 3 2 3H7M14 21h-9',
  profile: 'M3 19l5-7 4 3 4-8 5 6M3 21h18',
  levee: 'M3 8c3-2 6 2 9 0s6-2 9 0M3 13c3-2 6 2 9 0s6-2 9 0M3 18c3-2 6 2 9 0s6-2 9 0',
  pond: 'M12 3c4 5 6 8 6 11a6 6 0 0 1-12 0c0-3 2-6 6-11z',
  tile: 'M12 3v18M12 7l-7 3M12 7l7 3M12 12l-7 3M12 12l7 3M12 17l-7 3M12 17l7 3',
  rain: 'M7 14a4 4 0 1 1 1-8 5 5 0 0 1 9 2 3 3 0 0 1 0 6zM8 17l-1 3M12 17l-1 3M16 17l-1 3',
  export: 'M12 3v12M7 10l5 5 5-5M4 17v3h16v-3',
  search: 'M10.5 17a6.5 6.5 0 1 1 0-13 6.5 6.5 0 0 1 0 13zM20 20l-4.8-4.8',
  gps: 'M12 19a7 7 0 1 1 0-14 7 7 0 0 1 0 14zM12 15a3 3 0 1 1 0-6 3 3 0 0 1 0 6zM12 2v3M12 19v3M2 12h3M19 12h3',
  close: 'M6 6l12 12M18 6L6 18',
};
export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}
