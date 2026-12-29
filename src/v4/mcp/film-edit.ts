import type { FilmCommand } from "../film/types";

type Schema = Record<string, unknown>;
const text = { type: "string", minLength: 1, maxLength: 500000 };
const id = { type: "string", minLength: 1, maxLength: 128 };
const title = { type: "string", minLength: 1, maxLength: 512 };
const integer = { type: "integer", minimum: 0 };
const array = (items: Schema): Schema => ({ type: "array", items, maxItems: 10000 });
const object = (properties: Record<string, Schema>, optional: string[] = []): Schema => ({type:"object",properties,required:Object.keys(properties).filter(k=>!optional.includes(k)),additionalProperties:false});
const state = { type:"object", additionalProperties:title, maxProperties:10000 };
const outline = object({ id,scriptRevision:id,scenes:array(object({id,episodeId:id,title,locationId:id},["locationId"])), entities:array(object({id,kind:{enum:["character","location","prop"]},name:title})), beats:array(object({id,sceneId:id,kind:{enum:["action","dialogue"]},text,sourceStart:integer,sourceEnd:integer,speakerId:id,characterIds:array(id),props:array(id),stateBefore:state,stateAfter:state},["speakerId","characterIds","props","stateBefore","stateAfter"])) });
const proposal = object({id,scriptRevision:id,outlineId:id,shots:array(object({id,sceneId:id,title,beatIds:array(id),lines:array(object({beatId:id,speakerId:id,text})),durationTick:integer,referenceEntityIds:array(id)}))});
export const filmEditSchemas = [object({type:{const:"setFilmOutline"},outline}),object({type:{const:"addDirectorProposal"},proposal}),object({type:{const:"adoptDirectorProposal"},proposalId:id})];
// Only this finite set of schemas is evaluated. Core still performs source, speaker,
// reference, continuity, revision, and undo validation. No arbitrary command forwarding.
function checked(value: unknown, schema: Schema): boolean {
  if (Object.hasOwn(schema,"const")) return value === schema.const;
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  if (schema.type === "string") return typeof value === "string" && !!value.trim() && !value.includes("\0") && value.length <= Number(schema.maxLength);
  if (schema.type === "integer") return typeof value === "number" && Number.isSafeInteger(value) && value >= Number(schema.minimum);
  if (schema.type === "array") return Array.isArray(value) && value.length <= Number(schema.maxItems) && value.every(item=>checked(item,schema.items as Schema));
  if (schema.type !== "object" || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string,unknown>;
  if (schema.properties) {
    const props=schema.properties as Record<string,Schema>;
    return (schema.required as string[]).every(key=>Object.hasOwn(record,key)) && Object.entries(record).every(([key,item])=>Object.hasOwn(props,key)&&checked(item,props[key]!));
  }
  return Object.keys(record).length <= Number(schema.maxProperties) && Object.entries(record).every(([key,item])=>key!=="__proto__" && key!=="constructor" && key!=="prototype" && checked(key,id)&&checked(item,schema.additionalProperties as Schema));
}
export type FilmEdit = Extract<FilmCommand,{type:"setFilmOutline"|"addDirectorProposal"|"adoptDirectorProposal"}>;
export function parseFilmEdit(value: unknown): FilmEdit | undefined {
  return filmEditSchemas.some(schema=>checked(value,schema)) ? value as FilmEdit : undefined;
}
