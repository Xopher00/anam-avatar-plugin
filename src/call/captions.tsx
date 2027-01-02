import { useEffect, type CSSProperties } from "react";
import { AnamEvent, MessageRole, type AnamClient, type MessageStreamEvent } from "@anam-ai/js-sdk";
import { CaptionsIcon } from "lucide-react";
import { cn } from "cn";
import { Toaster, toast } from "sonner";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { Toggle } from "@/components/ui/toggle";

const useCaptions = create<{ on: boolean; set: (on: boolean) => void }>()(
  persist((set) => ({ on: true, set: (on) => set({ on }) }), { name: "anam-avatar.captions" }),
);

function Bubble({ role, text }: { role: MessageRole; text: string }) {
  const mine = role === MessageRole.USER;
  return (
    // Reversed, so that a long answer is cut at its start and not at its end.
    <div className={cn("flex max-h-24 w-fit max-w-4/5 flex-col-reverse overflow-hidden rounded-2xl px-3 py-2 text-sm shadow-md",
      mine ? "ml-auto bg-primary/90 text-primary-foreground" : "bg-black/65 text-white")}>
      <p>{text}</p>
    </div>
  );
}

// Sonner's own stylesheet pins it to the screen, and only an inline style wins over that.
const IN_PICTURE: CSSProperties = { position: "absolute", width: "calc(100% - 24px)" };

/** What is said in the call, for a few seconds each, over the picture. */
export function Captions({ client }: { client?: AnamClient }) {
  const on = useCaptions((state) => state.on);
  useEffect(() => {
    if (!on || !client) return;
    const said = new Map<string, string>();
    const show = ({ id, role, content }: MessageStreamEvent) => {
      const text = (said.get(id) ?? "") + content;
      said.set(id, text);
      // Sonner starts a bubble's time again at each update, so it outlasts the speaker.
      toast.custom(() => <Bubble role={role} text={text} />, { id });
    };
    client.addListener(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, show);
    return () => {
      client.removeListener(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, show);
      toast.dismiss();
    };
  }, [on, client]);
  return (
    <Toaster expand visibleToasts={3} gap={8} position="bottom-left" offset={12} mobileOffset={12} hotkey={[]}
      containerAriaLabel="Captions" style={IN_PICTURE} toastOptions={{ style: { width: "100%" } }} />
  );
}

export function CaptionsToggle() {
  const { on, set } = useCaptions();
  return (
    <Toggle aria-label="Captions" pressed={on} onPressedChange={set} className="size-9 shrink-0 rounded-full">
      <CaptionsIcon />
    </Toggle>
  );
}
