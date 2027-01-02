import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "cn";
import { MediaController, MediaMuteButton } from "media-chrome/react";
import type { Orientation } from "../host.js";
import type { PersonaRecord } from "../personas.js";

/** On a phone the open keyboard makes the page wider than it is high, so there the screen decides. */
export const orientation = (): Orientation =>
  (matchMedia("(pointer: coarse)").matches ? screen.orientation.type.startsWith("portrait") : innerHeight > innerWidth)
    ? "portrait" : "landscape";

export function onOrientation(changed: () => void) {
  addEventListener("resize", changed);
  return () => removeEventListener("resize", changed);
}

/** The persona's moving picture and the live video, in one box of the shape that Anam was asked for. */
export function PictureBox({ persona, shape, inCall, live, idleVideoUrl, children }: {
  persona?: PersonaRecord; shape: Orientation; inCall: boolean; live: boolean; idleVideoUrl?: string; children?: ReactNode;
}) {
  const idle = useRef<HTMLVideoElement>(null);
  // The gateway keeps the video of a persona's last call, so the first call has only Anam's link.
  const kept = persona && `/plugins/anam-avatar/call/face/${encodeURIComponent(persona.id)}.mp4`;
  const [playing, setPlaying] = useState(false);
  const shown = live && playing;
  const [missing, setMissing] = useState<string>();
  useEffect(() => setMissing(undefined), [kept, inCall]);
  const idleVideo = kept !== missing ? kept : inCall ? idleVideoUrl : undefined;
  // Not always the shape asked for: the supply has another one for some faces.
  const [aspectRatio, setAspectRatio] = useState<number>();
  useEffect(() => setAspectRatio(undefined), [shape, inCall]);
  useEffect(() => { if (!shown) void idle.current?.play().catch(() => {}); }, [shown, idleVideo]);
  return (
    <div data-testid="picture" style={{ aspectRatio }} className={cn("relative h-full max-w-full overflow-hidden rounded-2xl bg-muted", shape === "portrait" ? "aspect-2/3" : "aspect-3/2")}>
      <MediaController gesturesDisabled noHotkeys noAutohide className="absolute inset-0 size-full bg-transparent">
        <video id="anam-live" slot="media" autoPlay playsInline className="size-full object-cover"
          onPlaying={() => setPlaying(true)} onEmptied={() => setPlaying(false)}
          onResize={({ currentTarget: { videoWidth, videoHeight } }) => { if (videoWidth) setAspectRatio(videoWidth / videoHeight); }} />
        {/* The controller's own noAutohide keeps only the mouse pointer. */}
        {live && <MediaMuteButton {...{ noautohide: "", notooltip: "" }} slot="top-chrome" className="m-3 ml-auto rounded-full bg-black/50 p-2" />}
      </MediaController>
      {!shown && <span aria-hidden className="absolute inset-0 grid place-items-center text-7xl text-muted-foreground">{persona?.label[0]}</span>}
      {idleVideo && <video key={idleVideo} ref={idle} src={idleVideo} onError={() => setMissing(idleVideo)} muted loop playsInline autoPlay data-testid="idle" hidden={shown} className="absolute inset-0 size-full object-cover" />}
      {children}
    </div>
  );
}
