import { useEffect, useRef, useState } from "react";

export interface MidiEventPayload {
  midi: number;
  velocity: number;
  rawTimestamp: number;
}

export interface UseWebMidiOptions {
  onNoteOn?: (payload: MidiEventPayload) => void;
  onNoteOff?: (payload: MidiEventPayload) => void;
  onPedalChange?: (down: boolean) => void;
}

export interface WebMidiState {
  isSupported: boolean;
  connectedDevices: string[];
  activeDevice: string | null;
}

interface RawMidiMessageEvent {
  data: Uint8Array;
}

interface RawMidiInput {
  name?: string;
  onmidimessage: ((event: RawMidiMessageEvent) => void) | null;
}

interface RawMidiAccess {
  inputs: {
    values: () => IterableIterator<RawMidiInput>;
  };
  onstatechange: (() => void) | null;
}

export function useWebMidi({
  onNoteOn,
  onNoteOff,
  onPedalChange,
}: UseWebMidiOptions = {}): WebMidiState {
  const [isSupported, setIsSupported] = useState<boolean>(false);
  const [connectedDevices, setConnectedDevices] = useState<string[]>([]);
  const [activeDevice, setActiveDevice] = useState<string | null>(null);

  const onNoteOnRef = useRef(onNoteOn);
  const onNoteOffRef = useRef(onNoteOff);
  const onPedalChangeRef = useRef(onPedalChange);

  useEffect(() => {
    onNoteOnRef.current = onNoteOn;
    onNoteOffRef.current = onNoteOff;
    onPedalChangeRef.current = onPedalChange;
  });

  useEffect(() => {
    if (typeof navigator === "undefined" || !("requestMIDIAccess" in navigator)) {
      setIsSupported(false);
      return;
    }
    setIsSupported(true);

    let midiAccess: RawMidiAccess | null = null;

    const handleMidiMessage = (event: RawMidiMessageEvent) => {
      const data = event.data;
      if (!data || data.length < 2) return;
      const status = data[0] & 0xf0;
      const note = data[1];
      const velocity = data.length > 2 ? data[2] : 0;
      const now = performance.now();

      if (status === 0x90 && velocity > 0) {
        onNoteOnRef.current?.({
          midi: note,
          velocity,
          rawTimestamp: now,
        });
      } else if (status === 0x80 || (status === 0x90 && velocity === 0)) {
        onNoteOffRef.current?.({
          midi: note,
          velocity,
          rawTimestamp: now,
        });
      } else if (status === 0xb0 && note === 64) {
        // Sustain pedal (CC64)
        const isDown = velocity >= 64;
        onPedalChangeRef.current?.(isDown);
      }
    };

    const refreshInputs = (access: RawMidiAccess) => {
      const names: string[] = [];
      const inputs = access.inputs.values();
      for (const input of inputs) {
        if (input.name) {
          names.push(input.name);
        }
        input.onmidimessage = handleMidiMessage;
      }
      setConnectedDevices(names);
      setActiveDevice(names.length > 0 ? names[0] : null);
    };

    (navigator as unknown as { requestMIDIAccess: (opts?: { sysex: boolean }) => Promise<RawMidiAccess> })
      .requestMIDIAccess({ sysex: false })
      .then((access) => {
        midiAccess = access;
        refreshInputs(access);
        access.onstatechange = () => {
          refreshInputs(access);
        };
      })
      .catch(() => {
        setIsSupported(false);
      });

    return () => {
      if (midiAccess) {
        const inputs = midiAccess.inputs.values();
        for (const input of inputs) {
          input.onmidimessage = null;
        }
        midiAccess.onstatechange = null;
      }
    };
  }, []);

  return {
    isSupported,
    connectedDevices,
    activeDevice,
  };
}
