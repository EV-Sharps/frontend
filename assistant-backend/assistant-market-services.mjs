// API composition only: share the website's engines without HTTP self-calls.
import * as arbitrage from '../arb.mjs';
import { readDepthSnapshot as mainSnapshot, readDepthEntry as mainEntry, depthIsCurrent as mainCurrent } from '../main_depth_route.mjs';
import { readDepthSnapshot as nbaSnapshot, readDepthEntry as nbaEntry, depthIsCurrent as nbaCurrent } from '../nba_prop_depth_route.mjs';
import { readDepthSnapshot as scorerSnapshot, readDepthEntry as scorerEntry, depthIsCurrent as scorerCurrent } from '../atgs_depth_route.mjs';
import { createMarketDataService } from './assistant-market-data.mjs';

export const createAssistantMarketServices = options => createMarketDataService({...options,arbitrage,depthEngines:{
  main:{readSnapshot:mainSnapshot,readEntry:mainEntry,current:(entry,start,_book,now) => mainCurrent(entry,start,now)},
  nba:{readSnapshot:nbaSnapshot,readEntry:nbaEntry,current:(entry,start,_book,now) => nbaCurrent(entry,start,now)},
  scorer:{readSnapshot:scorerSnapshot,readEntry:scorerEntry,current:scorerCurrent},
}});
