import type { LoggedEvent } from "@fry/core";
import type { Component } from "@earendil-works/pi-tui";
import { AssistantMessageView, NoticeView, UserMessageView } from "./components.js";
import { modelLabel } from "./format.js";
import type { Theme } from "./theme.js";

export interface TranscriptOptions {
  showThinking: () => boolean;
}

/**
 * Build the views for logged events. Used to show a resumed session and by `fry replay`,
 * so a replay draws exactly what the live session drew.
 */
export function viewsForEvents(theme: Theme, events: readonly LoggedEvent[], options: TranscriptOptions): Component[] {
  const views: Component[] = [];
  let model: string | undefined;
  for (const event of events) {
    switch (event.type) {
      case "session.started":
        model = event.model;
        break;
      case "model.changed":
        if (model !== undefined && model !== event.model) {
          views.push(new NoticeView(theme, "info", `Model changed to ${modelLabel(event.model)}`));
        }
        model = event.model;
        break;
      case "user.message":
        views.push(new UserMessageView(theme, event.text));
        break;
      case "assistant.message":
        views.push(AssistantMessageView.fromEvent(theme, event, options));
        break;
      default:
        break;
    }
  }
  return views;
}

/** Render a whole session to plain lines at a fixed width, without a live terminal. */
export function renderTranscript(theme: Theme, events: readonly LoggedEvent[], width: number, options: TranscriptOptions): string[] {
  return viewsForEvents(theme, events, options).flatMap((v) => [...v.render(width)]);
}
