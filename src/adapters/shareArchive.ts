import {shareAtlas} from '../engine/atlas/share';
import {packWorldMapZip, unpackWorldMapZip, type ZipAssetInput} from './zipArchive';

/** Rebuild from the current sheets and referenced originals, never copy old ZIP entries. */
export async function shareWorldMapZip(input:Blob):Promise<Blob> {
  const old=await unpackWorldMapZip(input);
  const copy=shareAtlas(old.manifest,old.nodes);
  const assets=new Map<string,ZipAssetInput>();
  for(const doc of Object.values(copy.nodes))for(const {backdrop:b} of [doc.view,...doc.zLayers??[]]){
    if(!b?.hash||assets.has(b.hash))continue;
    const blob=old.assets.get(b.hash);
    if(!blob){
      if(doc.assets[b.assetId]?.dataUrl)continue;
      throw Error('缺少在用底图原件，未生成分享副本');
    }
    assets.set(b.hash,{blob,mimeType:b.mimeType||blob.type});
  }
  return packWorldMapZip({...copy,assets});
}
