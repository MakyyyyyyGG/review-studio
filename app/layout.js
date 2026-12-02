import "./globals.css";

export const metadata = {
  title: "Review Studio — Local UI Audit & Fix Workbench",
  description:
    "Local-only workbench for capturing, reviewing, iterating on, and verifying web UI improvements via Codex CLI.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#studio-main">
          Skip to workbench
        </a>
        {children}
      </body>
    </html>
  );
}
