import React from "react";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { renderHook } from "@testing-library/react";
import "@testing-library/jest-dom";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DarkModeToggle } from "./DarkModeToggle";
import { useTheme } from "../hooks/useTheme";

const STORAGE_KEY = "stellar-stream-theme";

describe("DarkModeToggle persistence boundary and failure (SSB-2026-1561)", () => {
  let getItemSpy: ReturnType<typeof vi.spyOn>;
  let setItemSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    setItemSpy = vi.spyOn(Storage.prototype, "setItem");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  describe("rendering", () => {
    it("renders a button with accessible label for light mode", () => {
      render(<DarkModeToggle theme="light" onToggle={vi.fn()} />);
      const btn = screen.getByRole("button");
      expect(btn).toHaveAttribute("aria-label", "Switch to dark mode");
      expect(btn).toHaveAttribute("aria-pressed", "false");
    });

    it("renders a button with accessible label for dark mode", () => {
      render(<DarkModeToggle theme="dark" onToggle={vi.fn()} />);
      const btn = screen.getByRole("button");
      expect(btn).toHaveAttribute("aria-label", "Switch to light mode");
      expect(btn).toHaveAttribute("aria-pressed", "true");
    });

    it("calls onToggle when clicked", () => {
      const onToggle = vi.fn();
      render(<DarkModeToggle theme="light" onToggle={onToggle} />);
      fireEvent.click(screen.getByRole("button"));
      expect(onToggle).toHaveBeenCalledOnce();
    });
  });

  describe("useTheme persistence — happy path", () => {
    it("writes the toggled preference to localStorage", async () => {
      const { result } = renderHook(() => useTheme());
      await act(async () => {
        result.current.toggleTheme();
      });
      const stored = localStorage.getItem(STORAGE_KEY);
      expect(["light", "dark"]).toContain(stored);
      expect(setItemSpy).toHaveBeenCalledWith(STORAGE_KEY, expect.any(String));
    });

    it("reads stored preference on mount and applies it", () => {
      localStorage.setItem(STORAGE_KEY, "dark");
      const { result } = renderHook(() => useTheme());
      expect(result.current.preference).toBe("dark");
      expect(result.current.theme).toBe("dark");
    });

    it("reads 'light' stored preference correctly", () => {
      localStorage.setItem(STORAGE_KEY, "light");
      const { result } = renderHook(() => useTheme());
      expect(result.current.preference).toBe("light");
      expect(result.current.theme).toBe("light");
    });

    it("falls back to system when stored value is unrecognised", () => {
      localStorage.setItem(STORAGE_KEY, "invalid-value");
      const { result } = renderHook(() => useTheme());
      expect(result.current.preference).toBe("system");
    });
  });

  describe("useTheme persistence — write failure boundary", () => {
    it("does not throw when localStorage.setItem throws QuotaExceededError", async () => {
      setItemSpy.mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
      const { result } = renderHook(() => useTheme());
      await expect(
        act(async () => {
          result.current.toggleTheme();
        })
      ).resolves.not.toThrow();
    });

    it("theme still toggles even when write fails", async () => {
      localStorage.setItem(STORAGE_KEY, "light");
      setItemSpy.mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });
      const { result } = renderHook(() => useTheme());
      const before = result.current.theme;
      await act(async () => {
        result.current.toggleTheme();
      });
      expect(result.current.theme).not.toBe(before);
    });
  });

  describe("useTheme persistence — read failure boundary", () => {
    it("does not throw when localStorage.getItem throws", () => {
      getItemSpy.mockImplementation(() => {
        throw new Error("SecurityError: access denied");
      });
      expect(() => renderHook(() => useTheme())).not.toThrow();
    });

    it("falls back to system preference when read throws", () => {
      getItemSpy.mockImplementation(() => {
        throw new Error("SecurityError: access denied");
      });
      const { result } = renderHook(() => useTheme());
      expect(result.current.preference).toBe("system");
    });
  });
});
