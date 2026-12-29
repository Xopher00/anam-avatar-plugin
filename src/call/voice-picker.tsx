import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Remote } from "comlink";
import { CheckIcon, ChevronsUpDownIcon } from "lucide-react";
import { useDebounce } from "use-debounce";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { FieldDescription } from "@/components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { Host, Voice } from "../host.js";

const SEARCH_PAUSE_MS = 300;

export function VoicePicker({ id, host, value, onChange }: { id: string; host: Remote<Host>; value: string; onChange(id: string): void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [picked, setPicked] = useState<Voice>();
  const [search] = useDebounce(typed.trim(), SEARCH_PAUSE_MS);
  const { data: voices = [], error, isFetching } = useQuery({
    queryKey: ["voices", search], queryFn: () => host.voices(search), enabled: open && search !== "",
  });
  const pick = (voice?: Voice) => {
    setPicked(voice);
    onChange(voice?.id ?? "");
    setOpen(false);
  };
  const name = !value ? "Default voice" : picked?.id === value ? picked.name : "Current voice";
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button id={id} type="button" variant="outline" role="combobox" aria-expanded={open} className="justify-between font-normal">
            {name}<ChevronsUpDownIcon className="opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-(--radix-popover-trigger-width) p-0">
          <Command shouldFilter={false}>
            <CommandInput value={typed} onValueChange={setTyped} placeholder="Warm, British, Finnish…" />
            <CommandList>
              <CommandEmpty>{error ? error.message : isFetching ? "Searching…" : search ? "No voice found." : "Type to search."}</CommandEmpty>
              <CommandGroup>
                {value && <CommandItem value="default" onSelect={() => pick()}>Default voice</CommandItem>}
                {voices.map((voice) => (
                  <CommandItem key={voice.id} value={voice.id} onSelect={() => pick(voice)}>
                    {voice.name}{voice.id === value && <CheckIcon className="ml-auto" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {picked?.sampleUrl && <FieldDescription><a href={picked.sampleUrl} target="_blank" rel="noreferrer">Listen to {picked.name}</a></FieldDescription>}
    </>
  );
}
