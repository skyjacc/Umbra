// The crescent from the popup header, redrawn as a path so it can sit on any colour.
export function Mark({ size, color, ring = true, x = 0, y = 0, id = 'm' }: { size: number; color: string; ring?: boolean; x?: number; y?: number; id?: string }) {
  return (
    <svg x={x} y={y} width={size} height={size} viewBox="0 0 32 32" fill="none" overflow="visible">
      <mask id={'cut-' + id}>
        <rect x="-8" y="-8" width="48" height="48" fill="#fff" />
        <circle cx="20.5" cy="13.5" r="11" fill="#000" />
      </mask>
      <circle cx="16" cy="16" r="12" fill={color} mask={`url(#cut-${id})`} />
      {ring && <circle cx="20.5" cy="13.5" r="11" stroke={color} strokeWidth="1.4" strokeOpacity="0.5" />}
    </svg>
  );
}
