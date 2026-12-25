import { presentations } from "../domain/messageInteraction.mjs";

export const INTERACTION_PRESENTATION_INSTRUCTIONS = 'For a user-editable progress log with one final submission, append one fenced `corptie-ui` JSON block at the end of the final answer. Example {"version":1,"type":"progress","title":"训练","unit":"组","target":3,"items":[{"name":"引体向上"}]}. Usually omit presentation. For special layouts or extra fields discover corptie_interaction_describe on demand.';

export const interactionDynamicTools = Object.freeze([{
  type:"function", name:"corptie_interaction_describe", executionEffect:"read", deferLoading:false,
  description:"Read the supported schema or optional presentation choices for a corptie-ui progress card.",
  inputSchema:{type:"object", additionalProperties:false, required:["type","topic"],
    properties:{type:{const:"progress",type:"string"},topic:{type:"string",enum:["schema","presentation"]}}}
}]);

export function callInteractionTool({arguments: args}) {
  if (args.topic === "presentation") return {optional:"presentation", values:presentations,
    guidance:"Omit for automatic selection. compact fits many items, quickEntry favors direct totals. grid, segmented, stepper and slider prefer a specific control when it fits. Users may override."};
  return {version:1,type:"progress",required:["title","unit","target","items"], limits:"One terminal block, 32 KiB. Title 60, unit 12, names 40 characters. 1..32 items. Integer target 1..9999.",
    items:"Each needs name. Optional target override, positive integer reps or seconds (not both), positive weightKg. Plan only.",
    extras:"Optional, up to two. number uses name, unit, min, max, step (max 3 decimals, positive step dividing range). rating uses name and 2..7 unique labels up to 24 characters.",
    example:{version:1,type:"progress",title:"训练",unit:"组",target:3,items:[{name:"深蹲",reps:10}],extras:[{type:"number",name:"时长",unit:"分钟",min:0,max:120,step:5}]}};
}
