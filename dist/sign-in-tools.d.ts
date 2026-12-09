import { type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { type ISignIn } from './sign-in.js';
export declare const registerSignInTools: <TShape extends z.ZodRawShape, TCredential>(server: McpServer, signIn: ISignIn<z.infer<z.ZodObject<TShape>>, TCredential>, target: z.ZodObject<TShape>) => void;
