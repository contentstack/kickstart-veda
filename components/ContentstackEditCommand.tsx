"use client";

import { useEffect, useRef } from "react";
import { useCommand } from "@vercel/toolbar/react";

// Vercel Toolbar command: select text on the page, open the toolbar menu, run
// "@contentstack" and type the new text. POSTs to app/api/contentstack/update-text,
// which updates and publishes the entry; ContentRefresher then reloads the page.
// Only team members see the toolbar, so visitors never see this command.

const SECRET_KEY = "contentstack-edit-secret";

export default function ContentstackEditCommand() {
  // The selection can collapse when the toolbar takes focus, so remember the last one.
  const lastSelection = useRef("");

  useEffect(() => {
    const remember = () => {
      const text = window.getSelection()?.toString().trim();
      if (text) lastSelection.current = text;
    };
    document.addEventListener("selectionchange", remember);
    return () => document.removeEventListener("selectionchange", remember);
  }, []);

  useCommand({
    label: "Contentstack: update selected text",
    aliases: ["@contentstack", "contentstack up", "cs up", "edit content"],
    badge: "CMS",
    badgeColor: "purple",
    onSelect: async () => {
      const selected = window.getSelection()?.toString().trim() || lastSelection.current;
      if (!selected) {
        window.alert("Select the text you want to change on the page, then run this command again.");
        return;
      }

      const replacement = window.prompt(`Replace "${selected}" with:`, selected);
      if (replacement === null) return;
      if (replacement.trim() === selected) return;

      let secret = window.localStorage.getItem(SECRET_KEY);
      if (!secret) {
        secret = window.prompt("Enter the CONTENTSTACK_EDIT_SECRET for this site (saved in this browser):");
        if (!secret) return;
        window.localStorage.setItem(SECRET_KEY, secret);
      }

      const response = await fetch("/api/contentstack/update-text", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-edit-secret": secret },
        body: JSON.stringify({ url: window.location.pathname, selected, replacement }),
      });
      const result = await response.json().catch(() => ({}));

      if (response.status === 401) window.localStorage.removeItem(SECRET_KEY);
      if (!response.ok) {
        window.alert(`Update failed: ${result.error ?? response.statusText}`);
        return;
      }

      window.alert(`Updated ${result.contentType}.${result.field} and published to ${result.published}. The page refreshes in a moment.`);
    },
  });

  return null;
}
