// desk's mark (assets/logo.svg without its background). The r uses the text
// colour so the mark reads on light and dark themes; the d's corner stays cyan.
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="460 360 1130 1330" aria-hidden="true">
      <path fill="currentColor" d="M512 1616 V1272 A402 402 0 0 1 914 870 H1257 Q1279 870 1279 892 V1001 Q1279 1023 1257 1023 H914 A248 248 0 0 0 666 1271 V1616 Q666 1638 644 1638 H534 Q512 1638 512 1616 Z" />
      <path fill="#00E5FF" d="M1405 410 H1513 Q1535 410 1535 432 V1616 Q1535 1638 1513 1638 H790 Q768 1638 768 1616 V1506 Q768 1484 790 1484 H1383 V432 Q1383 410 1405 410 Z" />
    </svg>
  );
}
