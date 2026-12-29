import type { Feed } from '../src/main/update/keys.ts';
import type { Channel } from '../src/shared/brand.ts';

export const ROOT: string;
export function distName(dev: boolean): string;
export function channelName(dev: boolean): Channel;
export function updateFeed(channel: Channel): Feed | null;
export function defines(dev: boolean): Record<string, string>;
export interface InterfaceFont { bundled: boolean; missing: string[]; css: string; says: string }
export const FONT_FILES: string[];
export function interfaceFont(dir?: string): InterfaceFont;
export function fontProblem(channel: Channel, font: InterfaceFont, systemFont: boolean): { stop?: string; warn?: string } | null;
