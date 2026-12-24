export default function CrewLinkLogo({ size = 32 }) {
  return <svg width={size} height={size} viewBox="0 0 40 40" fill="none" role="img" aria-label="CrewLink">
    <rect x="2" y="18" width="18" height="18" rx="6" fill="currentColor" opacity=".12" />
    <path d="m13 27 14-14" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    <rect x="3.5" y="19.5" width="15" height="15" rx="5" stroke="currentColor" strokeWidth="2.5" />
    <rect x="20" y="4" width="18" height="18" rx="6" fill="currentColor" />
    <path d="m25.5 13 2.5 2.5 4.5-5" stroke="var(--card, white)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
