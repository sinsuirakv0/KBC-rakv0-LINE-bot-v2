// Deterministic, conservative gate for KBC data access. No extra inference or catalog fetch.
// A prior character search is context, never permission to search again on ordinary chat.
const validRefs=refs=>Array.isArray(refs)?refs.filter(r=>r?.status==='ok'&&r.id!=null).slice(0,4):[];
const levelToken='(?:lv[. ]*|レベル\\s*)\\d{1,3}';
const levelOnly=new RegExp('^(?:(?:じゃあ|それなら|なら|では|次は|ちなみに|同じ|それを)\\s*)?'+levelToken+'\\s*(?:だと|なら|では|にして|に変更|の場合|は)?[？?！!。\\s]*$','i');
const explicitLookup=/^\/(?:unit|enemy|stage)\s+\S/i;
const game=/KBC|にゃんこ(?:大戦争)?|味方キャラ|敵キャラ|ユニット|ステージ|第[1234一二三四]形態/i;
const character=/キャラ(?:クター)?|ネコ(?!ちゃん|さん|好き|派)|敵キャラ|ユニット|ステージ/;
const namedUnit=/(?:ネコ(?!ちゃん|さん|好き|派|の|は|が|を|と|って)[ァ-ヺ一-龯]{1,24}|[ァ-ヺ一-龯]{1,24}ネコ)(?!ちゃん|さん)/;
const stats=/ステータス|能力値|基本性能|性能|体力|攻撃力|DPS|射程|攻撃範囲|コスト|再生産|攻撃頻度|攻撃発生|KB|速度|特性|妨害|本能|属性|耐性|無効|連続攻撃|入手方法|倍率/i;
const namedCharacterQuery=/^[\p{L}\p{N}・ー]{2,36}(?:って|は|とは|について)(?:どんな(?:キャラ|敵|ステージ)|何(?:の)?キャラ|どの(?:キャラ|敵))/u;
const specificStats=/DPS|射程|再生産|攻撃頻度|攻撃発生|攻撃範囲|連続攻撃|第[1234一二三四]形態|KB|本能(?:玉)?/i;
const idOrForm=/\bID\s*\d+|第[1234一二三四]形態/i;
const ask=/(?:教えて|おしえて|調べ(?:て|たい|る)|検索(?:して|したい)|見せて|知りたい|説明して|解説して|まとめて|確認して|比較|どのくらい|どれくらい|いくつ|何(?:個|回|秒|フレーム|円|倍|%|パーセント)?[？?]|何(?:が|の|ですか)|どんな|どのキャラ|どういう|(?:強い|弱い|高い|低い)[？?]|おすすめ)/;
const questionEnd=/[?？]|(?:ですか|なのか|かな|だっけ|は)[。！!\s]*$/;
const detailEnd=/(?:ステータス|能力値|基本性能|性能|体力|攻撃力|DPS|射程|攻撃範囲|コスト|再生産|攻撃頻度|攻撃発生|KB|速度|特性|妨害|本能|属性|耐性|無効|連続攻撃|入手方法|倍率|第[1234一二三四]形態)(?:だけ|のみ|は)?[。！!？?\s]*$/i;
const oldRef=/(?:さっき|先ほど|以前|前回|前)の(?:キャラ|敵|ステージ|ユニット|ネコ|KBC(?:の)?(?:キャラ|データ))/i;
const followCue=/^(?:(?:じゃあ|では|それなら|それ|その|そっち|同じ|あと|次は|ちなみに)[、,\s]*)/;
const fieldFollow=/^(?:(?:じゃあ|では|それなら|あと|次は|ちなみに)[、,\s]*)?(?:体力|攻撃力|DPS|射程|攻撃範囲|コスト|再生産|攻撃頻度|攻撃発生|KB|速度|特性|妨害|本能|属性|耐性|無効|連続攻撃|倍率|性能|ステータス)(?:は|も|だけ|のみ|を|について)?(?:教えて|おしえて|知りたい|調べて|見せて|いくつ|どのくらい|何|何秒)?[。？?！!\s]*$/i;
const specificSubjectField=/\S+(?:の|は|って|について)\s*(?:DPS|射程|再生産|攻撃頻度|攻撃発生|攻撃範囲|連続攻撃|第[1234一二三四]形態|KB|本能(?:玉)?)/i;
const nonGameSubject=/(?:私|わたし|自分|俺|僕|人間|スマホ|パソコン|PC|AI|bot|回答|返答|返信|返事)(?:の|は|が|って)[^。！？?]{0,18}(?:体力|ステータス|性能|速度|レベル|特性|キャラ|コスト)/i;
const meta=/(?:何(?:を)?言って|なに(?:を)?言って|意味(?:が)?(?:わから|分から|不明)|(?:返答|回答|返信|返事|発言|言い方|挙動|AI|bot)(?:が|は|を|について|の)?[^。！？?]{0,22}(?:おかし|変|間違|違う|なぜ|どうして|なんで|意味|理解|不自然)|(?:なんで|なぜ|どうして|何で)[^。！？?]{0,45}(?:検索|返答|回答|返信|返事)(?:した|する|して|なの|になっ))/i;
const noLookup=/(?:検索|照会|調べ(?:る|て)?|KBC(?:の)?(?:データ|検索))[^。！？?]{0,12}(?:しない|しなく|せず|不要|なし|いらない|やめ|ないで|必要ない|じゃなく|ではなく|じゃない|言ってない|頼んでない|聞いてない|求めてない)|(?:日常会話|普通の会話|雑談)(?:だけ|して|で|にして|しよう)|(?:作って|名前を考え|創作|架空のキャラ|キャラ設定|KBCとは|KBCって何|にゃんこ(?:大戦争)?(?:とは|って何))/i;

// Only treat name + explicit level + requested stat as a concrete lookup.
// Accept casual punctuation, hiragana and a leading greeting, but never derive
// a search name from an arbitrary conversational sentence.
const greetingPrefix=/^(おはよ[う〜ー]*|こんにちは|こんばんは|やあ|お疲れ(?:様|さま)?)[、,。！!？?\s]+/u;
const namedLevelQuery=new RegExp('^([\\p{L}\\p{N}・ー]{2,36}?)(?:の|は)?[、,。\\s]*('+levelToken+')[、,。\\s]*(?:の|での)?[、,。\\s]*(ステータス|すてーたす|能力値|基本(?:性能|せいのう)|性能|せいのう|体力|攻撃力|DPS|射程|コスト|速度|再生産|特性|本能)([\\s\\S]*)$','iu');
const broadField=/^(?:ステータス|すてーたす|能力値|基本(?:性能|せいのう)|性能|せいのう)$/;
const simpleStatTail=/^[、,。\s]*(?:を|が|は)?[、,。\s]*(?:見たい|みたい|見せて|みせて|教えて|おしえて|知りたい|調べて|確認して|表示して|お願いします|お願い)?[、,。！？!?\s]*$/u;
function namedLevel(q){
  const greeting=q.match(greetingPrefix)?.[1]??'';
  const rest=q.replace(greetingPrefix,'').trim();
  const m=rest.match(namedLevelQuery);
  if(!m||!simpleStatTail.test(m[4]))return null;
  const name=m[1],level=Number(m[2].match(/\d{1,3}/)[0]);
  if(/^(?:私|わたし|自分|俺|僕|人間|スマホ|パソコン|PC|AI|bot|ゲーム|ポケモン|プレイヤー|ユーザー|アカウント|レベル|キャラ|キャラクター|敵キャラ|敵|ステージ|前のキャラ|さっきのキャラ|それ|そのキャラ)$/i.test(name)||level<1||level>200)return null;
  return {query:name,level,form:'auto',broad:broadField.test(m[3]),greeting};
}

export function classify(question,context={}){
  const q=String(question??'').normalize('NFKC').trim();
  const recent=validRefs(context?.turns?.at?.(-1)?.references);
  const prior=validRefs(context?.lastRefs);
  const linked=oldRef.test(q)?prior:recent;
  const greeting=/^(?:おはよ[う〜ー]*|こんにちは|こんばんは|おやすみ|ありがと[う〜ー]*|了解|やあ|はい|うん|お疲れ(?:様|さま)?)[！!？?。〜ー\s]*$/u.test(q);
  const correction=/(?:そうじゃな|それ(?:は)?違|違う(?:よ|って|ぞ)|そんなこと(?:聞|頼|言)|聞いてない|頼んでない|って言ってない|じゃないよね)/.test(q);
  const named=namedLevel(q);
  const reaction=meta.test(q)||noLookup.test(q)||correction||(!game.test(q)&&nonGameSubject.test(q));
  const complex=!reaction&&(/比較|考察|詳しく|計算|検証|根拠|分析|理由|なぜ|長所|短所|最適|戦略|どうして|どっち|差分/.test(q)||q.length>190);
  const hasLevel=new RegExp(levelToken,'i').test(q);
  const searchRequest=ask.test(q)||questionEnd.test(q);
  const data=stats.test(q)||hasLevel||idOrForm.test(q);
  const target=game.test(q)||character.test(q)||namedUnit.test(q);
  const levelFollow=levelOnly.test(q)&&linked.some(r=>r.kind==='unit');
  // A short, concrete data-field follow-up is allowed only immediately after a
  // successful KBC turn (or an explicit reference to the previous character).
  const dataFollow=linked.length>0&&(
    fieldFollow.test(q)||
    (oldRef.test(q)&&data&&(searchRequest||detailEnd.test(q)||hasLevel))||
    (followCue.test(q)&&(/(?:それ|その|そっち|同じ)(?:の|って|は)?(?:体力|攻撃力|DPS|射程|性能|ステータス|強い|弱い|どっち)/i.test(q)||/^(?:じゃあ|では|それなら|それ|その|そっち)[、,\s]*(?:強い|弱い|どっち)[？?]/.test(q))&&searchRequest)
  );
  const subjectField=specificSubjectField.test(q)&&specificStats.test(q);
  const concreteTarget=(target&&data&&(searchRequest||detailEnd.test(q)||hasLevel))||
    (namedUnit.test(q)&&ask.test(q))||namedCharacterQuery.test(q)||
    (game.test(q)&&character.test(q)&&ask.test(q))||
    (subjectField&&(searchRequest||detailEnd.test(q)))||
    (idOrForm.test(q)&&(game.test(q)||stats.test(q))&&(searchRequest||data&&detailEnd.test(q)||hasLevel))||
    (game.test(q)&&/検索|調べて/.test(q)&&/\S.{2,}/.test(q));
  const kbc=explicitLookup.test(q)||(!reaction&&!greeting&&(levelFollow||dataFollow||concreteTarget||!!named));
  const freshStatus=recent.length===1&&context?.turns?.at?.(-1)?.formattedStatus===true;
  const directFollow=kbc&&levelFollow&&freshStatus&&recent[0].kind==='unit'&&/^\d+$/.test(String(recent[0].id))&&['f','c','s','u'].includes(recent[0].form);
  const directUnit=kbc&&!complex&&!oldRef.test(q)&&named?.broad?{query:named.query,level:named.level,form:named.form,greeting:named.greeting}:
    directFollow?{query:String(recent[0].id),level:Number(q.match(new RegExp(levelToken,'i'))[0].match(/\d{1,3}/)[0]),form:recent[0].form,greeting:''}:null;
  return {kbc,requireKbc:kbc,complex,greeting,levelFollow:kbc&&levelFollow,contextRefs:kbc&&(levelFollow||dataFollow)?linked:[],directUnit};
}
