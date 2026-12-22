/**
 * EUDR（森林破壊防止規則、規則 (EU) 2023/1115）の附属書 I の表。scripts/eudr-annex.ts が作る（手で直さない）。
 * 出どころ: EU 出版局の統合版 02023R1115-20260918（http://publications.europa.eu/resource/celex/02023R1115-20260918）。© European Union
 * 統合版は参考の本文で、法的に正しいのは官報の本文。
 */
export type EudrCommodity = 'cattle' | 'cocoa' | 'coffee' | 'oil_palm' | 'rubber' | 'soya' | 'wood';
/** 行ごとの除外（その行にあるときだけ効く） */
export const EUDR_EXCLUSIONS = ['used', 'waste', 'recovered', 'single_use_packing', 'reusable_packing', 'medicinal', 'correspondence'] as const;
export type EudrExclusion = (typeof EUDR_EXCLUSIONS)[number];
/** どの行にもかかる除外（附属書 I の注 5・前書き、第 1 条 2） */
export const EUDR_GENERAL_EXCLUSIONS = ['sample', 'waste_only', 'produced_before_2023_06_29'] as const;

export interface EudrAnnexRow {
  /** CN の番号（数字だけ。2〜8 桁） */
  code: string;
  /** 「ex」: 番号の一部だけが対象 */
  ex: boolean;
  commodity: EudrCommodity;
  /** 公式の英語 */
  text: string;
  exclusions: EudrExclusion[];
  /** この行だけの適用日（無ければ規則の適用日） */
  appliesFrom?: string;
}

export const EUDR_ANNEX_VERSION = '2026-09-18';
/** 統合版の英語の本文（番号の URL〔…/resource/celex/…〕は、ブラウザの言語が日本語だけだと開けない） */
export const EUDR_ANNEX_SOURCE_URL = 'https://publications.europa.eu/resource/cellar/06593f57-bc25-11f1-81de-01aa75ed71a1.0004.02/DOC_1';

export const EUDR_ANNEX_ROWS: EudrAnnexRow[] = [
  { code: '0102', ex: true, commodity: 'cattle', text: 'Live cattle', exclusions: [] },
  { code: '0201', ex: true, commodity: 'cattle', text: 'Meat of cattle, fresh or chilled', exclusions: [] },
  { code: '0202', ex: true, commodity: 'cattle', text: 'Meat of cattle, frozen', exclusions: [] },
  { code: '020610', ex: true, commodity: 'cattle', text: 'Edible offal of cattle, fresh or chilled', exclusions: [] },
  { code: '02062100', ex: true, commodity: 'cattle', text: 'Frozen cattle tongues', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '020622', ex: true, commodity: 'cattle', text: 'Edible cattle livers, frozen', exclusions: [] },
  { code: '020629', ex: true, commodity: 'cattle', text: 'Edible cattle offal (excluding tongues and livers), frozen', exclusions: [] },
  { code: '160250', ex: true, commodity: 'cattle', text: 'Other prepared or preserved meat, meat offal, blood, of cattle', exclusions: [] },
  { code: '1801', ex: false, commodity: 'cocoa', text: 'Cocoa beans, whole or broken, raw or roasted', exclusions: [] },
  { code: '1802', ex: false, commodity: 'cocoa', text: 'Cocoa shells, husks, skins and other cocoa waste', exclusions: ['waste'] },
  { code: '1803', ex: false, commodity: 'cocoa', text: 'Cocoa paste, whether or not defatted', exclusions: [] },
  { code: '1804', ex: false, commodity: 'cocoa', text: 'Cocoa butter, fat and oil', exclusions: [] },
  { code: '1805', ex: false, commodity: 'cocoa', text: 'Cocoa powder, not containing added sugar or other sweetening matter', exclusions: [] },
  { code: '1806', ex: false, commodity: 'cocoa', text: 'Chocolate and other food preparations containing cocoa', exclusions: [] },
  { code: '0901', ex: false, commodity: 'coffee', text: 'Coffee, whether or not roasted or decaffeinated; coffee husks and skins; coffee substitutes containing coffee in any proportion', exclusions: [] },
  { code: '21011100', ex: false, commodity: 'coffee', text: 'Extracts, essences, and concentrates of coffee', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '12071000', ex: true, commodity: 'oil_palm', text: 'Palm nuts and kernels', exclusions: [] },
  { code: '1511', ex: true, commodity: 'oil_palm', text: 'Palm oil and its fractions, whether or not refined, but not chemically modified', exclusions: ['waste'] },
  { code: '151321', ex: true, commodity: 'oil_palm', text: 'Crude palm kernel and babassu oil and fractions thereof, whether or not refined, but not chemically modified', exclusions: ['waste'] },
  { code: '151329', ex: true, commodity: 'oil_palm', text: 'Palm kernel and babassu oil and their fractions, whether or not refined, other than crude oil, but not chemically modified', exclusions: ['waste'] },
  { code: '151620', ex: true, commodity: 'oil_palm', text: 'Palm, palm kernel and babassu oils and their fractions, partly or wholly hydrogenated, inter-esterified, re-esterified or elaidinised, whether or not refined, but not further prepared', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '151800', ex: true, commodity: 'oil_palm', text: 'Palm, palm kernel and babassu oils and their fractions boiled, oxidised, dehydrated, sulphurised, blown, polymerised by heat in vacuum or in inert gas or otherwise chemically modified, excluding those of heading 1516 ; inedible mixtures or preparations of animal, vegetable or microbial fats or oils or of fractions of different fats or oils of this chapter, that contain or have been made using oil palm', exclusions: ['waste'], appliesFrom: '2027-12-30' },
  { code: '152000', ex: true, commodity: 'oil_palm', text: 'Crude glycerol, glycerol waters and lyes that have been produced using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '23066000', ex: true, commodity: 'oil_palm', text: 'Oilcake and other solid residues of palm nuts or kernels, whether or not ground or in the form of pellets, resulting from the extraction of palm nut or kernel fats or oils', exclusions: [] },
  { code: '290516', ex: true, commodity: 'oil_palm', text: 'Octanol (octyl alcohol) and isomers thereof, that have been synthesized using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '29051700', ex: true, commodity: 'oil_palm', text: 'Dodecan-1-ol (lauryl alcohol), hexadecan-1-ol (cetyl alcohol) and octadecan-1-ol (stearyl alcohol), that have been synthesized using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '29051900', ex: true, commodity: 'oil_palm', text: 'Other saturated monohydric alcohols, not elsewhere specified or included, that have synthesized using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '290545', ex: true, commodity: 'oil_palm', text: 'Glycerol, with a purity of 95 % or more (calculated on the weight of the dry product), that has been synthesized using oil palm', exclusions: ['medicinal'] },
  { code: '291539', ex: true, commodity: 'oil_palm', text: 'Esters of acetic acid, other than ethyl acetate, vinyl acetate, n-butyl acetate and dinoseb (ISO) acetate, that have been synthesized using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '291570', ex: true, commodity: 'oil_palm', text: 'Palmitic acid, stearic acid, their salts and esters that have been synthesized using oil palm', exclusions: ['medicinal'] },
  { code: '291590', ex: true, commodity: 'oil_palm', text: 'Saturated acyclic monocarboxylic acids, their anhydrides, halides, peroxides and peroxyacids; their halogenated, sulphonated, nitrated or nitrosated derivatives, other than formic acid, its salts and esters, acetic acid and its salts; acetic anhydride, esters of acetic acid, mono-, di- or trichloroacetic acids, their salts and esters, propionic acid, its salts and esters that have been synthesized using oil palm, butanoic acids, pentanoic acids, their salts and esters and palmitic acid, stearic acid, their salts and esters, that have been synthesized using oil palm', exclusions: ['medicinal'] },
  { code: '291615', ex: true, commodity: 'oil_palm', text: 'Oleic, linoleic, linolenic acids, their salts and esters that have been synthesized using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '29161910', ex: true, commodity: 'oil_palm', text: 'Undecenoic acids, its salts and esters that have been synthesized using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '292119', ex: true, commodity: 'oil_palm', text: 'Acyclic monoamines and their derivatives; salts thereof, other than methylamine, di- or trimethylamine and their salts, 2-(N,N-dimethylamino)ethylchloride hydrochloride, 2-(N,N-diethylamino)ethylchloride hydrochloride and 2-(N,N-diisopropylamino)ethylchloride hydrochloride, that have been synthesized using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '29239000', ex: true, commodity: 'oil_palm', text: 'Quaternary ammonium salts and hydroxides, other than choline and its salts, tetraethylammonium perfluorooctane sulphonate and didecyldimethylammonium perfluorooctane sulphonate, that have been synthesized using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '29241900', ex: true, commodity: 'oil_palm', text: 'Acyclic amides, carbamates and their salts, other than meprobamate (INN), fluoroacetamide (ISO), monocrotophos (ISO) and phosphamidon (ISO), that have been synthesized using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '34011100', ex: true, commodity: 'oil_palm', text: 'Soap in the form of bars, cakes, moulded pieces or shapes for toilet use (including medicated products), that contain or have been made using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '340120', ex: true, commodity: 'oil_palm', text: 'Soap in forms other than bars, cakes, moulded pieces or shapes, that contain or have been made using oil palm', exclusions: [], appliesFrom: '2027-12-30' },
  { code: '38231100', ex: true, commodity: 'oil_palm', text: 'Stearic acid, industrial that has been synthesized using oil palm', exclusions: ['medicinal'] },
  { code: '38231200', ex: true, commodity: 'oil_palm', text: 'Oleic acid, industrial that has been synthesized using oil palm', exclusions: ['medicinal'] },
  { code: '382319', ex: true, commodity: 'oil_palm', text: 'Industrial monocarboxylic fatty acids; acid oils from refining other than stearic acid, oleic acid and tall oil fatty acids, that have been synthesized using oil palm', exclusions: ['waste'] },
  { code: '38237000', ex: true, commodity: 'oil_palm', text: 'Industrial fatty alcohols that have been synthesized using oil palm', exclusions: [] },
  { code: '382499', ex: true, commodity: 'oil_palm', text: 'Other chemical products and preparations of the chemical or allied industries (including those consisting of mixtures of natural products), not elsewhere specified or included, that contain or have been made using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '390729', ex: true, commodity: 'oil_palm', text: 'Other polyethers in primary forms, other than bis(polyoxyethylene) methylphosphonate, that have been made using oil palm', exclusions: ['medicinal'], appliesFrom: '2027-12-30' },
  { code: '4001', ex: true, commodity: 'rubber', text: 'Natural rubber, balata, gutta-percha, guayule, chicle and similar natural gums, in primary forms or in plates, sheets or strip', exclusions: [] },
  { code: '4005', ex: true, commodity: 'rubber', text: 'Compounded rubber, unvulcanised, in primary forms or in plates, sheets or strip', exclusions: [] },
  { code: '4006', ex: true, commodity: 'rubber', text: 'Unvulcanised rubber in other forms (e.g. rods, tubes and profile shapes) and articles (e.g. discs and rings)', exclusions: [] },
  { code: '4007', ex: true, commodity: 'rubber', text: 'Vulcanised rubber thread and cord', exclusions: [] },
  { code: '4008', ex: true, commodity: 'rubber', text: 'Plates, sheets, strips, rods and profile shapes, of vulcanised rubber other than hard rubber', exclusions: ['used'] },
  { code: '4011', ex: true, commodity: 'rubber', text: 'New pneumatic tyres, of rubber', exclusions: [] },
  { code: '40129030', ex: true, commodity: 'rubber', text: 'Tyre treads', exclusions: [] },
  { code: '4013', ex: true, commodity: 'rubber', text: 'Inner tubes, of rubber', exclusions: [] },
  { code: '4015', ex: true, commodity: 'rubber', text: 'Articles of apparel and clothing accessories (including gloves, mittens and mitts), for all purposes, of vulcanised rubber other than hard rubber', exclusions: ['used'] },
  { code: '4017', ex: true, commodity: 'rubber', text: 'Hard rubber (e.g. ebonite) in all forms including waste and scrap; articles of hard rubber', exclusions: ['waste', 'used'] },
  { code: '12019000', ex: false, commodity: 'soya', text: 'Soya beans, whether or not broken: other', exclusions: [] },
  { code: '120810', ex: false, commodity: 'soya', text: 'Soya bean flour and meal', exclusions: [] },
  { code: '1507', ex: false, commodity: 'soya', text: 'Soya-bean oil and its fractions, whether or not refined, but not chemically modified', exclusions: [] },
  { code: '2304', ex: false, commodity: 'soya', text: 'Oilcake and other solid residues, whether or not ground or in the form of pellets, resulting from the extraction of soya-bean oil', exclusions: [] },
  { code: '4401', ex: true, commodity: 'wood', text: 'Fuel wood, in logs, in billets, in twigs, in faggots or in similar forms; wood in chips or particles; sawdust and wood waste and scrap, whether or not agglomerated in logs, briquettes, pellets or similar forms', exclusions: ['waste', 'single_use_packing'] },
  { code: '4402', ex: true, commodity: 'wood', text: 'Wood charcoal (including shell or nut charcoal), whether or not agglomerated', exclusions: [] },
  { code: '4403', ex: true, commodity: 'wood', text: 'Wood in the rough, whether or not stripped of bark or sapwood, or roughly squared', exclusions: ['used'] },
  { code: '4404', ex: true, commodity: 'wood', text: 'Hoopwood; split poles; piles, pickets and stakes of wood, pointed but not sawn lengthwise; wooden sticks, roughly trimmed but not turned, bent or otherwise worked, suitable for the manufacture of walking sticks, umbrellas, tool handles or the like; chipwood and the like', exclusions: ['used'] },
  { code: '4405', ex: true, commodity: 'wood', text: 'Wood wool; wood flour', exclusions: ['single_use_packing'] },
  { code: '4406', ex: true, commodity: 'wood', text: 'Railway or tramway sleepers (cross-ties) of wood', exclusions: ['used'] },
  { code: '4407', ex: true, commodity: 'wood', text: 'Wood sawn or chipped lengthwise, sliced or peeled, whether or not planed, sanded or end-jointed, of a thickness exceeding 6 mm', exclusions: ['used'] },
  { code: '4408', ex: true, commodity: 'wood', text: 'Sheets for veneering (including those obtained by slicing laminated wood), for plywood or for other similar laminated wood and other wood, sawn lengthwise, sliced or peeled, whether or not planed, sanded, spliced or end-jointed, of a thickness not exceeding 6 mm', exclusions: [] },
  { code: '4409', ex: true, commodity: 'wood', text: 'Wood (including strips and friezes for parquet flooring, not assembled) continuously shaped (tongued, grooved, rebated, chamfered, V-jointed, beaded, moulded, rounded or the like) along any of its edges, ends or faces, whether or not planed, sanded or end-jointed', exclusions: ['used'] },
  { code: '4410', ex: true, commodity: 'wood', text: 'Particle board, oriented strand board (OSB) and similar board (for example, waferboard) of wood or other ligneous materials, whether or not agglomerated with resins or other organic binding substances', exclusions: ['used'] },
  { code: '4411', ex: true, commodity: 'wood', text: 'Fibreboard of wood or other ligneous materials, whether or not bonded with resins or other organic substances', exclusions: ['used'] },
  { code: '4412', ex: true, commodity: 'wood', text: 'Plywood, veneered panels and similar laminated wood', exclusions: ['used'] },
  { code: '4413', ex: true, commodity: 'wood', text: 'Densified wood, in blocks, plates, strips or profile shapes', exclusions: ['used'] },
  { code: '4414', ex: true, commodity: 'wood', text: 'Wooden frames for paintings, photographs, mirrors or similar objects', exclusions: ['used'] },
  { code: '4415', ex: true, commodity: 'wood', text: 'Packing cases, boxes, crates, drums and similar packings, of wood; cable-drums of wood; pallets, box pallets and other load boards, of wood; pallet collars of wood', exclusions: ['used', 'single_use_packing', 'reusable_packing'] },
  { code: '4416', ex: true, commodity: 'wood', text: 'Casks, barrels, vats, tubs and other coopers’ products and parts thereof, of wood, including staves', exclusions: ['used', 'single_use_packing', 'reusable_packing'] },
  { code: '4417', ex: true, commodity: 'wood', text: 'Tools, tool bodies, tool handles, broom or brush bodies and handles, of wood; boot or shoe lasts and trees, of wood', exclusions: ['used'] },
  { code: '4418', ex: true, commodity: 'wood', text: 'Builders’ joinery and carpentry of wood, including cellular wood panels, assembled flooring panels, shingles and shakes', exclusions: ['used'] },
  { code: '4419', ex: true, commodity: 'wood', text: 'Tableware and kitchenware, of wood', exclusions: ['used'] },
  { code: '4420', ex: true, commodity: 'wood', text: 'Wood marquetry and inlaid wood; caskets and cases for jewellery or cutlery, and similar articles, of wood; statuettes and other ornaments, of wood; wooden articles of furniture not falling in Chapter 94', exclusions: ['used'] },
  { code: '4421', ex: true, commodity: 'wood', text: 'Other articles of wood', exclusions: ['used'] },
  { code: '47', ex: true, commodity: 'wood', text: 'Pulp of wood', exclusions: ['used', 'recovered'] },
  { code: '48', ex: true, commodity: 'wood', text: 'Paper and Paperboard: Articles of paper pulp, of paper or of paperboard', exclusions: ['waste', 'used', 'recovered', 'single_use_packing', 'reusable_packing', 'correspondence'] },
  { code: '94013100', ex: true, commodity: 'wood', text: 'Swivel seats with variable height adjustment, of wood', exclusions: ['used'] },
  { code: '94014100', ex: true, commodity: 'wood', text: 'Seats other than garden seats or camping equipment, convertible into beds, of wood', exclusions: ['used'] },
  { code: '94016100', ex: true, commodity: 'wood', text: 'Other seats, with wooden frames, upholstered', exclusions: ['used'] },
  { code: '94016900', ex: true, commodity: 'wood', text: 'Other seats, with wooden frames, other than upholstered', exclusions: ['used'] },
  { code: '94018000', ex: true, commodity: 'wood', text: 'Other seats, of wood', exclusions: ['used'] },
  { code: '94019190', ex: true, commodity: 'wood', text: 'Other parts of seats, of wood', exclusions: ['used'] },
  { code: '940330', ex: true, commodity: 'wood', text: 'Wooden furniture, and parts thereof', exclusions: ['used'] },
  { code: '940340', ex: true, commodity: 'wood', text: 'Wooden furniture, and parts thereof', exclusions: ['used'] },
  { code: '940350', ex: true, commodity: 'wood', text: 'Wooden furniture, and parts thereof', exclusions: ['used'] },
  { code: '940360', ex: true, commodity: 'wood', text: 'Wooden furniture, and parts thereof', exclusions: ['used'] },
  { code: '940391', ex: true, commodity: 'wood', text: 'Wooden furniture, and parts thereof', exclusions: ['used'] },
  { code: '94061000', ex: true, commodity: 'wood', text: 'Prefabricated buildings of wood', exclusions: ['used'] },
];

/** 産品の範囲の注（公式の英語。all は、どの行にもかかる除外） */
export const EUDR_ANNEX_NOTES: Partial<Record<EudrCommodity | 'all', string>> = {
  all: 'This Regulation does not apply to: (a) Samples of products, which are of negligible value and quantity and can be consumed or used only to solicit orders for goods of the type they represent under the condition that the manner of presentation and quantity, for products of the same type or quality, rule out its consumption or use for any purpose other than that of seeking orders; (b) Products which are to undergo examination, analysis or tests to determine their composition, quality or other technical characteristics for purposes of information or industrial or commercial research under the condition that the products to be analysed, examined or tested are either completely used up or destroyed in the course of the examination, analysis or testing, or kept or returned for no other reason and purposes than complying with legal or contractual obligations related to examination, analysis or testing.',
  cattle: 'This Regulation only applies to cattle of the genus Bos and its sub-generas: Bos, Bibos, Novibos, and Poephagus falling under HS subheadings 0102 21 and 0102 29 . It does not apply to buffalo (Syncerus genus) or bison (Bison genus) or any other live bovine animals.',
  oil_palm: 'This Regulation applies to oil palm of Elaeis spp. (including Elaeis guineensis). It does not apply to babassu oil from genus Attalea spp. (including Attalea speciosa) and other vegetable oils from other palm tree species.',
  rubber: 'This Regulation applies to rubber of Hevea brasiliensis. It does not apply to balata, gutta-percha, guayule, chicle and similar natural gums produced with other species and to synthetic rubber products.',
  wood: 'This Regulation does not apply to bamboo, rattan and other materials of a woody nature and therefore it does also not apply to relevant products listed under the relevant commodity ‘Wood’ to the extent that those products are made of bamboo, rattan and other materials of a woody nature.',
};
