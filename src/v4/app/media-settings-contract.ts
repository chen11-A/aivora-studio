export interface MediaToolPaths {ffmpegPath:string;ffprobePath:string}
export interface MediaDoctorResult {
 paths:MediaToolPaths;
 status:"ready"|"unavailable";
 versions:{ffmpeg?:string;ffprobe?:string};
 checks:{name:string;passed:boolean}[];
 message:string;
}
export type MediaSettingsRequest={kind:"checkMediaTools"}|{kind:"configureMediaTools"}|{kind:"resetMediaTools"};
