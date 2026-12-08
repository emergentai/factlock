export interface Project {
  name: string;
  url: string;
  rev: string;
  language: string;
  paths: string[];
  reviewed: (file: string) => boolean;
  firstParent?: boolean;
}
export const PROJECTS: Record<string, Omit<Project, 'name'>>;
export function project(name?: string): Project;
