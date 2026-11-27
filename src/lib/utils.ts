import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Teach tailwind-merge our custom radius tokens (rounded-control / rounded-tile from globals.css).
const twMerge = extendTailwindMerge({ extend: { theme: { radius: ["control", "tile"] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
