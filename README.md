# Clean Player

مشغّل SirTV مستقل بواجهة عربية RTL، يعرض مباريات اليوم والغد ويشغّل رابط البث داخل المشغّل النظيف.

## Node.js server

المجلد المعتمد للتشغيل:

`clean-player/self-hosted/node/`

يتطلب Node.js 20 أو أحدث.

```bash
cd clean-player/self-hosted/node
npm start
```

الاستضافة يجب أن تمرّر المنفذ عبر متغير البيئة `PORT`.

## Features

- جدول مباريات SirTV لليوم والغد.
- ترتيب المباريات حسب وقت البداية.
- أسماء الفريقين وشعاراتهما والتوقيت والحالة فقط؛ لا يعرض اسم البطولة.
- تحديث الجدول تلقائياً كل دقيقة، مع تخزين مؤقت قصير على الخادم.
- عند اختيار مباراة، يحاول الخادم العثور على رابط مشغّل SirTV ويضعه في خانة رابط البث.
- أدوات التشغيل والإيقاف والصوت والكتم وملء الشاشة واختيار الجودات التي يعلنها المصدر.
- واجهة عربية متجاوبة مع الهاتف.

## API

- `GET /health`
- `GET /api/matches?day=today`
- `GET /api/matches?day=tomorrow`
- `GET /api/stream?url=<SirTV-match-page>`
- `GET /api/qualities?u=<SirTV-player-url>`
- `GET /api/live.m3u8?u=<SirTV-player-url>`

## Notes

The Node implementation is the active self-hosted player. The PHP and userscript folders are retained as separate legacy/distribution variants and are not used by the Node server.
