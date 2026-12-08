// Small stroke icons for the public booking pages. Decorative: the text next
// to each icon carries the meaning, so they are hidden from screen readers.
const paths = {
  clock: "M10 18a8 8 0 100-16 8 8 0 000 16zM10 6v4l2.5 2.5",
  person: "M10 10a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM3.5 17.5c.8-3 3.4-4.75 6.5-4.75s5.7 1.75 6.5 4.75",
  pin: "M10 18s6-5.2 6-10a6 6 0 10-12 0c0 4.8 6 10 6 10zM10 10a2 2 0 100-4 2 2 0 000 4z",
  globe: "M10 18a8 8 0 100-16 8 8 0 000 16zM2 10h16M10 2c2.2 2.3 3.2 5 3.2 8s-1 5.7-3.2 8c-2.2-2.3-3.2-5-3.2-8s1-5.7 3.2-8z",
  check: "M5 10.5l3.2 3.2L15 7",
  chevronLeft: "M12 5l-5 5 5 5",
  chevronRight: "M8 5l5 5-5 5",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, className = "h-4 w-4" }: { name: IconName; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
