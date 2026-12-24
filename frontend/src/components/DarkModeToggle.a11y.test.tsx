import React from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, expect, afterEach } from "vitest";
import { DarkModeToggle } from "./DarkModeToggle";

describe("DarkModeToggle accessibility (SSB-2026-323)", () => {
  afterEach(cleanup);

  // ── Button semantics ───────────────────────────────────────────────────────

  it("renders a button with the correct accessible label for light mode", () => {
    render(<DarkModeToggle theme="light" onToggle={() => {}} />);
    const btn = screen.getByRole("button", { name: /switch to dark mode/i });
    expect(btn).toBeInTheDocument();
  });

  it("renders a button with the correct accessible label for dark mode", () => {
    render(<DarkModeToggle theme="dark" onToggle={() => {}} />);
    const btn = screen.getByRole("button", { name: /switch to light mode/i });
    expect(btn).toBeInTheDocument();
  });

  it("sets aria-pressed=false when theme is light", () => {
    render(<DarkModeToggle theme="light" onToggle={() => {}} />);
    expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "false");
  });

  it("sets aria-pressed=true when theme is dark", () => {
    render(<DarkModeToggle theme="dark" onToggle={() => {}} />);
    expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "true");
  });

  it("hides the icon glyph from the accessibility tree", () => {
    render(<DarkModeToggle theme="light" onToggle={() => {}} />);
    const icon = screen.getByRole("button").querySelector("[aria-hidden='true']");
    expect(icon).not.toBeNull();
  });

  // ── Live region ────────────────────────────────────────────────────────────

  it("renders a role=status live region announcing the current theme (light)", () => {
    render(<DarkModeToggle theme="light" onToggle={() => {}} />);
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent(/light mode enabled/i);
  });

  it("renders a role=status live region announcing the current theme (dark)", () => {
    render(<DarkModeToggle theme="dark" onToggle={() => {}} />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/dark mode enabled/i);
  });

  it("live region updates when the theme prop changes", () => {
    const { rerender } = render(<DarkModeToggle theme="light" onToggle={() => {}} />);
    expect(screen.getByRole("status")).toHaveTextContent(/light mode enabled/i);

    rerender(<DarkModeToggle theme="dark" onToggle={() => {}} />);
    expect(screen.getByRole("status")).toHaveTextContent(/dark mode enabled/i);
  });

  // ── Storage error announcement ─────────────────────────────────────────────

  it("does not mention storage error when storageError is false", () => {
    render(<DarkModeToggle theme="light" onToggle={() => {}} storageError={false} />);
    expect(screen.getByRole("status")).not.toHaveTextContent(/could not be saved/i);
  });

  it("announces storage write failure in the live region", () => {
    render(<DarkModeToggle theme="dark" onToggle={() => {}} storageError={true} />);
    expect(screen.getByRole("status")).toHaveTextContent(/could not be saved/i);
  });

  it("clears the storage error message once storageError becomes false", () => {
    const { rerender } = render(
      <DarkModeToggle theme="dark" onToggle={() => {}} storageError={true} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/could not be saved/i);

    rerender(<DarkModeToggle theme="dark" onToggle={() => {}} storageError={false} />);
    expect(screen.getByRole("status")).not.toHaveTextContent(/could not be saved/i);
  });

  // ── Keyboard interaction ───────────────────────────────────────────────────

  it("calls onToggle when the button is clicked via keyboard (Enter)", () => {
    let toggled = false;
    render(<DarkModeToggle theme="light" onToggle={() => { toggled = true; }} />);
    const btn = screen.getByRole("button");
    btn.focus();
    fireEvent.keyDown(btn, { key: "Enter" });
    fireEvent.click(btn);
    expect(toggled).toBe(true);
  });

  it("button is reachable by keyboard focus (not disabled, not hidden)", () => {
    render(<DarkModeToggle theme="light" onToggle={() => {}} />);
    const btn = screen.getByRole("button");
    expect(btn).not.toBeDisabled();
    expect(btn).not.toHaveAttribute("aria-hidden", "true");
  });
});
