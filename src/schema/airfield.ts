/** Fractional lateral centres shared by the city plan and its small-scale symbol.
 * These are cartographic design choices, not operational separation standards. */
export function stripCentres(n:number){
  switch(n){
    case 4:return [-.418,-.215,.215,.418];
    case 3:return [-.404,-.21,.37];
    case 2:return [-.35,.35];
    default:return [-.29];
  }
}

export function fieldFits([length,width]:[number,number],n:number){
  return length>=[0,2000,2700,3300,3800][n]&&width>=[0,720,1280,1840,2240][n]&&
    width<=Math.min(n===1?2000:3100,length*.65);
}
