// Use the existing generated sport exports; never expand the all-sport bundle.
// A fresh worker per selection isolates RECORD globals and is terminated by the page.
self.onmessage = ({ data }) => {
    const sports = ['mlb', 'mlb_open', 'nba', 'nhl', 'nfl', 'ncaab', 'wnba', 'mlb_main', 'nhl_main', 'nba_main'];
    try {
        if (!sports.includes(data.sport)) throw new Error('Unsupported sport');
        importScripts(`record_${data.sport}${data.longshots ? '_long' : ''}.js`);
        if (typeof RECORD !== 'object' || RECORD === null || Array.isArray(RECORD)) {
            throw new Error('Invalid record export');
        }
        self.postMessage({ records: RECORD, updated: typeof RECORD_UPD === 'undefined' ? null : RECORD_UPD });
    } catch (error) {
        self.postMessage({ error: error.message });
    }
    self.close();
};
