// Hands each surface its own host's feed (client/feed.ts): Paseo runs the client entry once per host, and a component
// only knows its host by id.
import { createContext, useContext, useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type { HostFeed } from "./feed.ts";

const Feed = createContext<HostFeed | null>(null);

export function withFeed<Props extends object>(feed: HostFeed, Component: ComponentType<Props>): (props: Props) => ReactNode {
  return function WithFeed(props: Props) { return <Feed.Provider value={feed}><Component {...props} /></Feed.Provider>; };
}

/** This host's feed, kept open while the caller is mounted. */
export function useFeed(): HostFeed {
  const feed = useContext(Feed);
  if (!feed) throw new Error("This part of Dictation was added without withFeed (index.client.tsx).");
  useEffect(() => feed.retain(), [feed]);
  return feed;
}

/** The same, drawn again whenever the settings change. */
export function useSettingsFeed(): HostFeed {
  const feed = useFeed();
  useSyncExternalStore(feed.subscribe, () => feed.revision, () => feed.revision);
  return feed;
}
