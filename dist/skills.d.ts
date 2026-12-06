import { type SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
export declare const skillsDirectory: (moduleUrl: string) => string;
export declare const loadServedSkills: (directory: string) => Promise<SkillCatalog | undefined>;
