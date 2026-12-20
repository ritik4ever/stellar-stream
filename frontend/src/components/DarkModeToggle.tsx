import type { Theme } from "../hooks/useTheme";

interface DarkModeToggleProps {
  theme: Theme;
  onToggle: () => void;
  storageError?: boolean;
}

export function DarkModeToggle({ theme, onToggle, storageError = false }: DarkModeToggleProps) {
  const isDark = theme === "dark";
  const label = isDark ? "Switch to light mode" : "Switch to dark mode";
  const statusText = isDark ? "Dark mode enabled" : "Light mode enabled";

  return (
    <div className="dark-mode-toggle-wrapper">
      <button
        type="button"
        className="btn-ghost dark-mode-toggle"
        onClick={onToggle}
        aria-label={label}
        aria-pressed={isDark}
        title={label}
      >
        <span aria-hidden="true">{isDark ? "☀" : "🌙"}</span>
      </button>
      {/* Polite live region: announces the new theme to screen readers after each toggle. */}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {statusText}
        {storageError ? " — theme preference could not be saved." : ""}
      </span>
    </div>
  );
}
