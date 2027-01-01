import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "cn";
import { MediaController, MediaMuteButton } from "media-chrome/react";
import type { Orientation } from "../host.js";

/** On a phone the open keyboard makes the page wider than it is high, so there the screen decides. */
export const orientation = (): Orientation =>
  (matchMedia("(pointer: coarse)").matches ? screen.orientation.type.startsWith("portrait") : innerHeight > innerWidth)
    ? "portrait" : "landscape";

export function onOrientation(changed: () => void) {
  addEventListener("resize", changed);
  return () => removeEventListener("resize", changed);
}

/** The persona's moving picture and the live video, in one box of the shape that Anam was asked for. */
export function PictureBox({ shape, inCall, live, idleVideoUrl, onVideo, children }: {
  shape: Orientation; inCall: boolean; live: boolean; idleVideoUrl?: string;
  onVideo(video: HTMLVideoElement): void; children?: ReactNode;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const idle = useRef<HTMLVideoElement>(null);
  // Not always the shape asked for: the supply has another one for some faces.
  const [aspectRatio, setAspectRatio] = useState<number>();
  useEffect(() => setAspectRatio(undefined), [shape, inCall]);
  useEffect(() => onVideo(video.current!), []);
  useEffect(() => { if (!live) void idle.current?.play().catch(() => {}); }, [live, idleVideoUrl]);
  return (
    <div data-testid="picture" style={{ aspectRatio }} className={cn("relative h-full max-w-full overflow-hidden rounded-2xl bg-muted", shape === "portrait" ? "aspect-2/3" : "aspect-3/2")}>
      <MediaController gesturesDisabled noHotkeys noAutohide className="absolute inset-0 size-full bg-transparent">
        <video ref={video} id="anam-live" slot="media" autoPlay playsInline className="size-full object-cover"
          onResize={({ currentTarget: { videoWidth, videoHeight } }) => { if (videoWidth) setAspectRatio(videoWidth / videoHeight); }} />
        {live && <MediaMuteButton slot="top-chrome" className="m-3 ml-auto rounded-full bg-black/50 p-2" />}
      </MediaController>
      {idleVideoUrl && <video ref={idle} src={idleVideoUrl} muted loop playsInline autoPlay data-testid="idle" hidden={live} className="absolute inset-0 size-full object-cover" />}
      {children}
    </div>
  );
}
