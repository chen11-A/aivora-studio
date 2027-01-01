export type RenderRequest={kind:"renderPass";projectId:string;revision:number;sha256:string}&(
  |{action:"inspect"}
  |{action:"quote";question:string}
  |{action:"confirm";consent:true;digest:string;limit:number}
  |{action:"finish";pull:boolean;reveal:boolean;matte:boolean;level:boolean}
);
export type RenderFinding={kind:"fact"|"suggestion";text:string;frameIds:string[];confidence:number};
export type RenderOpinion={outcome:string;findings:RenderFinding[]};
export type RenderAnswer=
  |{kind:"renderFrames";frames:{id:string;frame:number;image:string}[]}
  |{kind:"renderQuote";model:string;account:string;provider:string;oldIds:string[];requestId:string;old:number;
      cost:number;total:number;digest:string;expires:number;message:string;count:number;prompt:string}
  |{kind:"renderOpinion";sourceId:string;opinion:RenderOpinion;note:string}
  |{kind:"renderFile";path:string;sha256:string;note:string;url?:string};
