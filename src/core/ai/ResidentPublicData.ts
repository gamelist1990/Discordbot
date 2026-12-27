export type WeatherRequest={day:0|1;location?:string};
export const weatherLocation=(value:string):string|undefined=>{
    const s=value.trim().replace(/[。！!？?]+$/u,'').replace(/(?:でお願い|で|です)$/u,'').trim();
    if(!/^[\p{L}][\p{L}\p{M} .・ー-]{0,35}$/u.test(s)||
        /(?:今日|明日|天気|ニュース|調べ|お願い|くれ|教え|知りたい|どこ|こちら|私|日本全国)/u.test(s))return;
    return s;
};
type WeatherContext={
    pending?:{day:0|1};
    resolved?:{day?:0|1;location:string};
};
type PlaceMatch={kind:'one';location:string}|{kind:'none'|'ambiguous'};
const escapeRE=(key:string)=>key.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&');

// Resolve a single verified alias, not the whole sentence. Keep multiple
// candidates ambiguous rather than silently using the first city.
function knownWeatherPlace(text:string):PlaceMatch{
    const hits=new Map<string,string>();
    for(const m of text.matchAll(knownPlacePattern)){
        const location=m[1]!;
        hits.set(jpPlaces[location]!,location);
    }
    if(hits.size===0)return {kind:'none'};
    if(hits.size>1)return {kind:'ambiguous'};
    return {kind:'one',location:hits.values().next().value!};
}
export function residentNamedWeatherPlace(text:string):string|undefined{
    const match=knownWeatherPlace(text);
    return match.kind==='one'?match.location:undefined;
}
const correctionLead=/^(?:違う(?:って|よ)?|いや(?:いや)?|だから|じゃなくて|訂正|やっぱり)[、,:：\s]*/u;
const fillerLead=/^(?:え[っッ]?と(?:ね|ー)?|うーん|んー+|あのね|あの)[、,\s]*/u;
function weatherLocationReply(text:string):string|undefined{
    const end=/\s*(?:でお願いします|でお願い|でよろしく|(?<=[\p{Script=Han}\p{Script=Katakana}])で|です(?:って|よ|ね)?|だ(?:って|よ|ね)|じゃなくて|(?<=\p{Script=Han})(?:よ|ね|は))$/u;
    let candidate=text.trim().replace(/[。！!？?、,]+$/u,'');
    // Prefer a city after the speaker explicitly replaces an earlier one.
    const correction=/(?:じゃなくて|ではなく(?:て)?|じゃなく|ではなく)[、,\s]*(.+)$/u.exec(candidate);
    if(correction)candidate=correction[1]!;
    for(let n=0;n<3;n++)candidate=candidate.replace(correctionLead,'').replace(fillerLead,'').trim();
    candidate=candidate.replace(end,'').trim();
    if(/^(?:ありがとう|了解|どうも|うん|はい|そう|別に|ところで|もういい)/u.test(candidate))return;
    if(candidate.length>36||/[\r\n]/u.test(candidate))return;
    // A missing slot does not authorize a lookup of arbitrary chat text.
    if(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(candidate)){
        const alias=jpAlias(candidate)??jpAlias(candidate.replace(/[都府県市区]$/u,''));
        if(!alias&&!/^[\p{Script=Han}\p{Script=Katakana}ヶケー・]{2,20}$/u.test(candidate)
            && !/^[\p{Script=Hiragana}\p{Script=Han}]{2,18}[市町村区]$/u.test(candidate))return;
    }
    return weatherLocation(candidate);
}

// Read a date and a contextual weather question as separate pieces.
function contextualWeatherDay(text:string):0|1|undefined{
    const match=/^(?:(?:じゃあ|なら|で|ほな|ちなみに|それで)[、,\s]*)?(今日|きょう|本日|明日|あした)(?:は|も|の)?[、,\s]*(.*)$/u.exec(text.trim());
    if(!match)return;
    const rest=match[2]!.replace(/[？?。！!〜…\s]+$/u,'').trim();
    if(rest&& !/^(?:どう(?:なん(?:だろ(?:う)?|やろ(?:う)?|かな|ですか|なの)?|だろ(?:う)?|やろ(?:う)?|かな|なの|ですか|なりそう|なる)?|(?:天気|天候|予報|降水確率)(?:は|も|って|教えて|調べて)?|(?:雨|雪)(?:は|が|も)?(?:降る|ある|かな|どう|なん|ですか)?|(?:晴れ|曇り)(?:る|かな|そう|ですか)?|傘(?:は|が|って)?(?:いる|要る|必要)(?:かな|なん|ですか)?)(?:ね|の|ん|んかな)?$/u.test(rest))return;
    return /明日|あした/u.test(match[1]!)?1:0;
}
export function resolveResidentWeather(text:string,ctx:WeatherContext={}):WeatherRequest|null{
    const explicit=parseForecast(text);
    if(explicit?.location)return explicit;
    const day=contextualWeatherDay(text);
    if(day!==undefined){
        if(ctx.pending)return {day};
        if(ctx.resolved)return {day,location:ctx.resolved.location};
    }
    if(explicit)return explicit;
    const corrected=correctionLead.test(text.trim())||/(?:じゃなく|ではなく)/u.test(text);
    const resolvedDay=ctx.pending?.day??(corrected?ctx.resolved?.day:undefined);
    const location=resolvedDay===undefined?undefined:weatherLocationReply(text);
    if(location&&resolvedDay!==undefined)return {day:resolvedDay,location};
    return null;
}
export function parseForecast(text:string):WeatherRequest|null{
    // A question about the weather API itself does not authorize a lookup.
    const confirmation=/^(?:で[、, ]*|ところで[、, ]*)?(今日|きょう|明日|あした)の?([\p{L}\p{M}・ー]{1,18}?)(?:は|の)?(?:小雨|雨|雪|晴れ|曇り)(?:だよね|よね|かな|降る|なの|なんだっけ|[？?])[。！？?\s]*$/u.exec(text.trim())
        ?? /^([\p{L}\p{M}・ー]{1,18}?)(?:は|の)(今日|きょう|明日|あした)(?:の)?(?:小雨|雨|雪|晴れ|曇り)(?:だよね|よね|かな|降る|なの|なんだっけ|[？?])[。！？?\s]*$/u.exec(text.trim())?.map((v,i,m)=>i===1?m[2]:i===2?m[1]:v);
    if(confirmation){
        const known=knownWeatherPlace(text);
        const location=known.kind==='one'?known.location:known.kind==='none'?weatherLocationReply(confirmation[2]!):undefined;
        if(location)return {day:/明日|あした/u.test(confirmation[1])?1:0,location};
    }
    if(/(?:API|仕組み|とは何)/iu.test(text))return null;
    if(!/(?:今|今日|きょう|本日|明日|あした|[の:：]|[？?]|調べ|教え)/u.test(text))return null;
    const day=/(?:明日|あした)/u.test(text)?1:0;
    // Avoid broad guessing when there is no recognized weather intent.
    const corrected=/(?:じゃなくて|ではなく(?:て)?|じゃなく|ではなく)[、,\s]*(.+)$/u.exec(text);
    const known=knownWeatherPlace(corrected?.[1]??text);
    if(!/(?:天気|天候|降水確率)/u.test(text)&&
        !(known.kind!=='none'&&/(?:今日|きょう|明日|あした)(?:の)?予報/u.test(text)))return null;
    if(known.kind==='one')return {day,location:known.location};
    if(known.kind==='ambiguous')return {day};
    const explicit=/^(?:天気(?:予報)?|天候)\s*[:：]\s*(.+)$/u.exec(text);
    const clean=text.replace(/(?:今日|きょう|本日|明日|あした)の?/gu,'');
    const location=explicit?.[1]??/(?:^|[\s、,：:！!])([\p{L}\p{M} .・ー-]{1,36}?)(?:の|での)(?:天気|天候|降水確率)/u.exec(clean)?.[1]
        ??/^(?:今日|明日)?(?:の)?(?:天気|天候)[\s、,]+(.+?)\s*$/u.exec(text)?.[1];
    const accepted=location&&weatherLocationReply(location);
    return accepted?{day,location:accepted}:{day};
}

type Place={name:string;admin1?:string;country_code?:string;latitude:number;longitude:number;timezone?:string;population?:number};
// The geocoder works best with Latin GeoNames spellings. Keep common Japanese
// prefectures and metros usable without sending additional search requests.
const jpPlaces:Record<string,string>={北海道:'Sapporo',札幌:'Sapporo',青森:'Aomori',岩手:'Morioka',盛岡:'Morioka',
    宮城:'Sendai',仙台:'Sendai',秋田:'Akita',山形:'Yamagata',福島:'Fukushima',茨城:'Mito',水戸:'Mito',
    栃木:'Utsunomiya',宇都宮:'Utsunomiya',群馬:'Maebashi',前橋:'Maebashi',埼玉:'Saitama',さいたま:'Saitama',
    千葉:'Chiba',東京:'Tokyo',新宿:'Shinjuku',渋谷:'Shibuya',八王子:'Hachioji',神奈川:'Yokohama',
    横浜:'Yokohama',川崎:'Kawasaki',新潟:'Niigata',富山:'Toyama',石川:'Kanazawa',金沢:'Kanazawa',
    福井:'Fukui',山梨:'Kofu',甲府:'Kofu',長野:'Nagano',岐阜:'Gifu',静岡:'Shizuoka',浜松:'Hamamatsu',
    愛知:'Nagoya',名古屋:'Nagoya',三重:'Tsu',滋賀:'Otsu',大津:'Otsu',京都:'Kyoto',大阪:'Osaka',
    堺:'Sakai',兵庫:'Kobe',神戸:'Kobe',奈良:'Nara',和歌山:'Wakayama',鳥取:'Tottori',島根:'Matsue',
    松江:'Matsue',岡山:'Okayama',広島:'Hiroshima',山口:'Yamaguchi',徳島:'Tokushima',香川:'Takamatsu',
    高松:'Takamatsu',愛媛:'Matsuyama',松山:'Matsuyama',高知:'Kochi',福岡:'Fukuoka',北九州:'Kitakyushu',
    佐賀:'Saga',長崎:'Nagasaki',熊本:'Kumamoto',大分:'Oita',宮崎:'Miyazaki',鹿児島:'Kagoshima',
    沖縄:'Naha',那覇:'Naha'};
// A neighboring kanji/kana word is not a boundary. Match common
// inflection/particles and immediate weather words; avoid matching 山口 in 山口組.
const jpAlias=(key:string)=>Object.hasOwn(jpPlaces,key)?jpPlaces[key]:undefined;
const knownPlacePattern=new RegExp(
    '(?<![\\p{Script=Han}\\p{Script=Katakana}a-zA-Z])('+
    Object.keys(jpPlaces).sort((a,b)=>b.length-a.length).map(escapeRE).join('|')+
    ')(?:[都府県市区])?(?=$|[^\\p{Script=Han}\\p{Script=Katakana}a-zA-Z]|天気|天候|予報|降水|雨|晴れ|曇り|雪)',
    'gu');
const validCoord=(n:unknown,limit:number)=>typeof n==='number'&&Number.isFinite(n)&&Math.abs(n)<=limit;
type Fetcher=typeof fetch;
async function json(url:URL,fetcher:Fetcher,signal:AbortSignal):Promise<any>{
    const r=await fetcher(url,{signal,redirect:'error',headers:{Accept:'application/json'}});
    if(!r.ok)throw new Error('public API returned '+r.status);
    return r.json();
}
const weatherCodes:Record<number,string>={0:'快晴',1:'晴れ',2:'晴れ時々曇り',3:'曇り',45:'霧',48:'霧',
    51:'霧雨',53:'霧雨',55:'霧雨',56:'着氷性の霧雨',57:'着氷性の霧雨',
    61:'小雨',63:'雨',65:'強い雨',66:'着氷性の雨',67:'着氷性の雨',71:'小雪',73:'雪',75:'大雪',
    77:'粒雪',80:'にわか雨',81:'にわか雨',82:'強いにわか雨',85:'にわか雪',86:'強いにわか雪',
    95:'雷雨',96:'ひょうを伴う雷雨',99:'ひょうを伴う雷雨'};
const measure=(n:unknown,suffix:string)=>typeof n==='number'&&Number.isFinite(n)?Number(n.toFixed(1))+suffix:null;

export async function lookupResidentForecast(query:WeatherRequest,fetcher:Fetcher=fetch):Promise<string>{
    const place=query.location&&weatherLocation(query.location);
    if(!place)return 'どこの天気？ 市区町村を教えて。';
    const deadline=AbortSignal.timeout(10_000);
    try{
        const geo=new URL('https://geocoding-api.open-meteo.com/v1/search');
        const key=place.replace(/[都道府県市区]$/u,'');
        const geoname=jpAlias(place)??jpAlias(key)??place;
        geo.search=new URLSearchParams({name:geoname,count:'5',language:'ja',format:'json'}).toString();
        if(/\p{Script=Han}/u.test(place))geo.searchParams.set('countryCode','JP');
        const body=await json(geo,fetcher,deadline);
        let places:Place[]=Array.isArray(body.results)?body.results.filter((p:any)=>validCoord(p?.latitude,90)&&validCoord(p?.longitude,180)&&typeof p?.name==='string'):[];
        if(!places.length&&geo.searchParams.has('countryCode')){
            geo.searchParams.delete('countryCode');
            const other=await json(geo,fetcher,deadline);
            places=Array.isArray(other.results)?other.results.filter((p:any)=>validCoord(p?.latitude,90)&&validCoord(p?.longitude,180)&&typeof p?.name==='string'):[];
        }
        if(!places.length)return 'その地名は見つからなかった。都道府県か市区町村の名前をもう一度教えて。';
        const p=places[0];
        const url=new URL('https://api.open-meteo.com/v1/forecast');
        url.search=new URLSearchParams({latitude:String(p.latitude),longitude:String(p.longitude),timezone:'auto',forecast_days:'2',
            daily:'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max',
            current:'temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m',wind_speed_unit:'ms'}).toString();
        const data=await json(url,fetcher,deadline);
        const d=data.daily,n=query.day, stamp=d?.time?.[n];
        if(typeof stamp!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(stamp))return '予報データが取れなかった。';
        const checks=[['最高',measure(d.temperature_2m_max?.[n],'℃')],['最低',measure(d.temperature_2m_min?.[n],'℃')],
            ['降水確率（最大）',measure(d.precipitation_probability_max?.[n],'%')],['最大風速',measure(d.wind_speed_10m_max?.[n],'m/s')]];
        const weather=weatherCodes[d.weather_code?.[n]];
        const observed=query.day===0?[
            ['いま',measure(data.current?.temperature_2m,'℃')],['体感',measure(data.current?.apparent_temperature,'℃')],
            ['湿度',measure(data.current?.relative_humidity_2m,'%')]].filter(x=>x[1]).map(x=>x.join(' ')).join(' / '):'';
        const clean=(text:string)=>text.replace(/[\r\n<>@]/gu,'').slice(0,45);
        const label=clean(p.name)+(p.admin1&&p.admin1!==p.name?'（'+clean(p.admin1)+'）':'');
        return [label+'の'+(n===0?'今日':'明日')+'の予報（'+stamp+'、現地時間）'+(weather?'：'+weather:''),
            checks.filter(x=>x[1]).map(x=>x.join(' ')).join(' / '),observed,
            '出典: [Open-Meteo](https://open-meteo.com/en/docs)'].filter(Boolean).join('\n');
    }catch{
        return '天気APIから今は取得できなかった。予報を推測せず、少し時間を空けてもう一度試してね。';
    }
}
