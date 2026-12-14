// A compact built-in emoji shortcode table (gemoji-style names), no network and no dependency.
// One `name glyph` pair per line keeps the file small; `emojiMatches` ranks by prefix then substring.

const TABLE = `
smile 😄
smiley 😃
grinning 😀
grin 😁
laughing 😆
joy 😂
rofl 🤣
sweat_smile 😅
blush 😊
innocent 😇
wink 😉
relieved 😌
heart_eyes 😍
kissing_heart 😘
kissing 😗
yum 😋
stuck_out_tongue 😛
stuck_out_tongue_winking_eye 😜
zany_face 🤪
sunglasses 😎
nerd_face 🤓
star_struck 🤩
partying_face 🥳
smirk 😏
unamused 😒
disappointed 😞
pensive 😔
worried 😟
confused 😕
slightly_frowning_face 🙁
frowning 😦
cry 😢
sob 😭
cold_sweat 😰
fearful 😨
scream 😱
angry 😠
rage 😡
triumph 😤
weary 😩
tired_face 😫
sleepy 😪
sleeping 😴
mask 😷
face_with_thermometer 🤒
nauseated_face 🤢
sneezing_face 🤧
hot_face 🥵
cold_face 🥶
dizzy_face 😵
exploding_head 🤯
cowboy_hat_face 🤠
thinking 🤔
face_with_monocle 🧐
shushing_face 🤫
zipper_mouth_face 🤐
hugs 🤗
face_palm 🤦
shrug 🤷
neutral_face 😐
expressionless 😑
no_mouth 😶
roll_eyes 🙄
grimacing 😬
lying_face 🤥
hushed 😯
astonished 😲
flushed 😳
pleading_face 🥺
slightly_smiling_face 🙂
upside_down_face 🙃
money_mouth_face 🤑
drooling_face 🤤
clown_face 🤡
ghost 👻
skull 💀
alien 👽
robot 🤖
poop 💩
see_no_evil 🙈
hear_no_evil 🙉
speak_no_evil 🙊
+1 👍
thumbsup 👍
-1 👎
thumbsdown 👎
ok_hand 👌
v ✌️
crossed_fingers 🤞
metal 🤘
call_me_hand 🤙
point_up 👆
point_down 👇
point_left 👈
point_right 👉
raised_hand ✋
wave 👋
clap 👏
raised_hands 🙌
open_hands 👐
pray 🙏
handshake 🤝
muscle 💪
fist 👊
punch 👊
writing_hand ✍️
nail_care 💅
selfie 🤳
eyes 👀
eye 👁️
brain 🧠
tongue 👅
lips 👄
ear 👂
nose 👃
baby 👶
boy 👦
girl 👧
man 👨
woman 👩
older_man 👴
older_woman 👵
person_shrugging 🤷
heart ❤️
red_heart ❤️
orange_heart 🧡
yellow_heart 💛
green_heart 💚
blue_heart 💙
purple_heart 💜
black_heart 🖤
white_heart 🤍
broken_heart 💔
two_hearts 💕
sparkling_heart 💖
heartbeat 💓
heartpulse 💗
revolving_hearts 💞
gift_heart 💝
fire 🔥
100 💯
sparkles ✨
star ⭐
star2 🌟
dizzy 💫
boom 💥
zap ⚡
sunny ☀️
cloud ☁️
rainbow 🌈
snowflake ❄️
umbrella ☔
droplet 💧
ocean 🌊
earth_americas 🌎
moon 🌙
full_moon 🌕
sun_with_face 🌞
dog 🐶
cat 🐱
mouse 🐭
rabbit 🐰
fox_face 🦊
bear 🐻
panda_face 🐼
koala 🐨
tiger 🐯
lion 🦁
cow 🐮
pig 🐷
frog 🐸
monkey_face 🐵
chicken 🐔
penguin 🐧
bird 🐦
eagle 🦅
duck 🦆
owl 🦉
bat 🦇
wolf 🐺
horse 🐴
unicorn 🦄
bee 🐝
bug 🐛
butterfly 🦋
snail 🐌
turtle 🐢
snake 🐍
dragon 🐉
whale 🐳
dolphin 🐬
fish 🐟
octopus 🐙
crab 🦀
shark 🦈
rose 🌹
sunflower 🌻
tulip 🌷
cherry_blossom 🌸
four_leaf_clover 🍀
herb 🌿
evergreen_tree 🌲
palm_tree 🌴
cactus 🌵
mushroom 🍄
apple 🍎
green_apple 🍏
banana 🍌
orange 🍊
lemon 🍋
watermelon 🍉
grapes 🍇
strawberry 🍓
cherries 🍒
peach 🍑
pineapple 🍍
avocado 🥑
tomato 🍅
eggplant 🍆
carrot 🥕
corn 🌽
hot_pepper 🌶️
potato 🥔
bread 🍞
croissant 🥐
cheese 🧀
egg 🥚
bacon 🥓
hamburger 🍔
fries 🍟
pizza 🍕
hotdog 🌭
taco 🌮
burrito 🌯
sushi 🍣
ramen 🍜
spaghetti 🍝
rice 🍚
curry 🍛
cake 🍰
birthday 🎂
cookie 🍪
chocolate_bar 🍫
candy 🍬
lollipop 🍭
doughnut 🍩
ice_cream 🍨
popcorn 🍿
coffee ☕
tea 🍵
beer 🍺
beers 🍻
wine_glass 🍷
cocktail 🍸
tropical_drink 🍹
champagne 🍾
clinking_glasses 🥂
soccer ⚽
basketball 🏀
football 🏈
baseball ⚾
tennis 🎾
volleyball 🏐
golf ⛳
trophy 🏆
medal_sports 🏅
dart 🎯
video_game 🎮
game_die 🎲
guitar 🎸
musical_note 🎵
notes 🎶
microphone 🎤
headphones 🎧
movie_camera 🎥
clapper 🎬
art 🎨
tada 🎉
confetti_ball 🎊
balloon 🎈
gift 🎁
ribbon 🎀
car 🚗
taxi 🚕
bus 🚌
bike 🚲
train 🚆
airplane ✈️
rocket 🚀
ship 🚢
house 🏠
office 🏢
hospital 🏥
school 🏫
tent ⛺
mountain ⛰️
beach_umbrella 🏖️
phone 📱
telephone ☎️
computer 💻
keyboard ⌨️
desktop_computer 🖥️
printer 🖨️
camera 📷
tv 📺
radio 📻
battery 🔋
bulb 💡
flashlight 🔦
book 📖
books 📚
notebook 📓
memo 📝
pencil2 ✏️
pen 🖊️
clipboard 📋
pushpin 📌
paperclip 📎
scissors ✂️
lock 🔒
unlock 🔓
key 🔑
hammer 🔨
wrench 🔧
gear ⚙️
link 🔗
chart_with_upwards_trend 📈
chart_with_downwards_trend 📉
bar_chart 📊
calendar 📆
alarm_clock ⏰
hourglass ⌛
watch ⌚
mag 🔍
bell 🔔
mega 📣
email 📧
envelope ✉️
package 📦
money_with_wings 💸
moneybag 💰
dollar 💵
credit_card 💳
gem 💎
crown 👑
tshirt 👕
jeans 👖
dress 👗
shoe 👞
sneaker 👟
high_heel 👠
hat 🎩
ring 💍
umbrella2 ☂️
white_check_mark ✅
check ✔️
heavy_check_mark ✔️
x ❌
negative_squared_cross_mark ❎
warning ⚠️
no_entry ⛔
stop_sign 🛑
question ❓
exclamation ❗
bangbang ‼️
interrobang ⁉️
heavy_plus_sign ➕
heavy_minus_sign ➖
arrow_right ➡️
arrow_left ⬅️
arrow_up ⬆️
arrow_down ⬇️
arrows_counterclockwise 🔄
repeat 🔁
back 🔙
soon 🔜
new 🆕
free 🆓
ok 🆗
sos 🆘
cool 🆒
up 🆙
red_circle 🔴
orange_circle 🟠
yellow_circle 🟡
green_circle 🟢
large_blue_circle 🔵
purple_circle 🟣
black_circle ⚫
white_circle ⚪
red_square 🟥
green_square 🟩
blue_square 🟦
flag_white 🏳️
checkered_flag 🏁
triangular_flag_on_post 🚩
rainbow_flag 🏳️‍🌈
`

export interface Emoji {
  name: string
  glyph: string
}

/** Every shortcode, in table order. */
export const EMOJI: readonly Emoji[] = TABLE.split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "")
  .map((line) => {
    const space = line.indexOf(" ")
    return { name: line.slice(0, space), glyph: line.slice(space + 1) }
  })

const BY_NAME = new Map(EMOJI.map((entry) => [entry.name, entry.glyph]))

/** The glyph for an exact shortcode (`smile`), or undefined. */
export function emojiByName(name: string): string | undefined {
  return BY_NAME.get(name.toLowerCase())
}

/** Shortcodes matching a query: names that start with it first, then names that contain it. */
export function emojiMatches(query: string, limit = 6): Emoji[] {
  const q = query.toLowerCase()
  if (q === "") return []
  const starts: Emoji[] = []
  const contains: Emoji[] = []
  for (const entry of EMOJI) {
    if (entry.name.startsWith(q)) starts.push(entry)
    else if (entry.name.includes(q)) contains.push(entry)
    if (starts.length >= limit) break
  }
  return [...starts, ...contains].slice(0, limit)
}

/** The `:query` at the end of the text, where a shortcode is being typed, or null. */
export function trailingQuery(value: string): { query: string; start: number } | null {
  const found = /(^|[\s(])(:([a-z0-9_+-]{1,32}))$/i.exec(value)
  if (!found || found[2] === undefined || found[3] === undefined) return null
  return { query: found[3], start: value.length - found[2].length }
}

/** `:smile:` typed in full, at the end of the text: the shortcode and where it starts, or null. */
export function closedShortcode(value: string): { glyph: string; start: number } | null {
  const found = /(^|[\s(]):([a-z0-9_+-]{1,32}):$/i.exec(value)
  if (!found || found[2] === undefined) return null
  const glyph = emojiByName(found[2])
  if (glyph === undefined) return null
  return { glyph, start: value.length - found[2].length - 2 }
}
