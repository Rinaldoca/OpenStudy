import { createContext } from "react";

/** Something to show enlarged in the Ask panel's viewer: an image URL, or
 *  mermaid's (already sanitized) SVG markup. */
export type FigureView = { src: string } | { svg: string };

/** Provided by the Ask panel; diagrams and images in answers call it on click. */
export const OpenFigureContext = createContext<((f: FigureView) => void) | null>(null);
