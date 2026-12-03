export function Mark({ plus = false }: { plus?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {plus ? (
        <path d="M12 5v14M5 12h14" />
      ) : (
        <path d="M5 4h10l4 4v12H5zM14 4v5h5M8 13h8M8 16h5" />
      )}
    </svg>
  );
}
