import { Link } from "@tanstack/react-router";

/** "Settings" as a link in a line of text. */
export function SettingsLink() {
  return (
    <Link
      to="/settings"
      className="underline decoration-app-bg-3 underline-offset-2 hover:text-app-fg-4"
    >
      Settings
    </Link>
  );
}
