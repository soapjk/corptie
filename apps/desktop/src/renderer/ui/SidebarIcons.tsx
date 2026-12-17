// Match the symbols used by MainWindowNavigationRail. The workbench button
// overrides the generic console symbol with a house.
const rail = {
  console: <path d="M1.7 10.7 11 2.8a1.5 1.5 0 0 1 2 0l4.1 3.5V4h2v4l3.2 2.7M4.8 8.2v11.2q0 1.4 1.4 1.4h3.5v-6q0-.9.9-.9h2.8q.9 0 .9.9v6h3.5q1.4 0 1.4-1.4V8.2"/>,
  automations: <>
    <path d="m10.4 15.7-4.8 6.4 2.1-8.8H3.8q-1 0-.4-1L12.2 2q.6-.7.4.4l-2 7.1h4.2"/>
    <circle cx="16.6" cy="16.6" r="5.6"/><path d="M16.6 13.4v3.3l2 1.3"/>
  </>,
  worktrees: <path d="M11.7 21v-7q0-3.6-3.2-5.5L3 5m0 0 1.1 5M3 5l5.1-.9m3.6 10.4c0-6.7 7.2-4 9-11m0 0-4.7 2m4.7-2 .8 5.1"/>,
  resources: <path d="M1.7 6.2q0-2.1 2.1-2.1h4.7q1 0 1.7.8l1.7 1.6h8.3q2.1 0 2.1 2.1v9.6q0 2.1-2.1 2.1H3.8q-2.1 0-2.1-2.1ZM2 9.4h20"/>,
  settings: <>
    <path d="M9.8 4.1 10.4 2h3.2l.6 2.1 2 .9 2-1 2.1 2.2-1 2 .8 1.8 2.1.5v3l-2.1.6-.8 1.9 1 2-2.1 2.1-2-1-2 .8-.6 2.1h-3.2l-.6-2.1-2-.8-2 1L3.7 18l1-2-.8-1.9-2.1-.6v-3l2.1-.5.8-1.8-1-2L5.8 4l2 1Z"/>
    <circle cx="12" cy="12" r="3.5"/>
  </>
}

export function RailIcon({ tab }: { tab: keyof typeof rail }) {
  return <svg data-icon={tab} aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none"
    stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">{rail[tab]}</svg>
}

// Same two paths and opening endpoints as ProjectOutlineFolderIcon.
export function ProjectFolder({ open }: { open: boolean }) {
  return <svg aria-hidden="true" className="project-folder" viewBox="0 0 18 14" width="18" height="14"
    stroke="currentColor" strokeLinejoin="round" strokeLinecap="round" fill="none">
    <path d="M1 12.5V2.5Q1 1.5 2 1.5H6L8 3.5H15Q16 3.5 16 4.5V11.5Q16 12.5 15 12.5H1"/>
    <path className="flap" d={open ? 'M1 12.5L4 6.5L17 6.5L14 12.5Z' : 'M1 12.5L1 4.5L16 4.5L15 12.5Z'}/>
  </svg>
}
