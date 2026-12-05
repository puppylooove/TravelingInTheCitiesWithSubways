const CITY_INFO = {
  "shanghai": {
    "name": "上海",
    "region": "310000",
    "aliases": [
      "上海",
      "上海市",
      "shanghai"
    ],
    "dataUrl": "/data/shanghai.json"
  },
  "beijing": {
    "name": "北京",
    "region": "110000",
    "aliases": [
      "北京",
      "北京市",
      "beijing"
    ],
    "dataUrl": "/data/beijing.json"
  },
  "guangzhou": {
    "name": "广州",
    "region": "440100",
    "aliases": [
      "广州",
      "广州市",
      "guangzhou"
    ],
    "dataUrl": "/data/guangzhou.json"
  },
  "hangzhou": {
    "name": "杭州",
    "region": "330100",
    "aliases": [
      "杭州",
      "杭州市",
      "hangzhou"
    ],
    "dataUrl": "/data/hangzhou.json"
  },
  "chengdu": {
    "name": "成都",
    "region": "510100",
    "aliases": [
      "成都",
      "成都市",
      "chengdu"
    ],
    "dataUrl": "/data/chengdu.json"
  }
};

if (typeof module !== 'undefined') module.exports = { CITY_INFO };
