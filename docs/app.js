"use strict";
const el = id => document.getElementById(id);
const map = L.map("map",{preferCanvas:true});
L.tileLayer("https://services.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}", {
  maxZoom: 19, attribution: 'Basemap: Esri and <a href="https://services.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer">data contributors</a>'
}).addTo(map);
const projectionService = "https://delivery.maps.gov.bc.ca/arcgis/rest/services/Utilities/Geometry/GeometryServer/project";
// EPSG:1188 explicitly aligns geographic NAD83 with the WGS84 web display.
function projectPoints(points, inSR, outSR) {
  return new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error("Projection timed out")),30000);
    L.esri.get.JSONP(projectionService, {
      inSR,outSR,transformation:1188,transformForward:inSR !== 4326,
      geometries:{geometryType:"esriGeometryMultipoint",geometries:[{points}]}
    }, (error,response)=>{
      clearTimeout(timer);
      const projected = response?.geometries?.[0]?.points;
      if (error || projected?.length !== points.length ||
          projected.some(p=>!Number.isFinite(p[0]) || !Number.isFinite(p[1]))) {
        reject(Error("Provincial coordinate conversion failed"));
      } else resolve(projected);
    });
  });
}

async function projectPreview(features, epsg, current) {
  // Share identical vertices, including those in stacked strata and adjacent parcels.
  const vertices = new Map();
  for (const {geometry} of features) {
    if (!geometry || !["Polygon","MultiPolygon"].includes(geometry.type)) throw Error("Missing polygon");
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    for (const polygon of polygons) for (const ring of polygon) for (const point of ring) {
      const key = point.join(",");
      if (!vertices.has(key)) vertices.set(key,[]);
      vertices.get(key).push(point);
    }
  }
  const groups = [...vertices.values()];
  // Short GETs work across origins, including on GitHub Pages.
  const batch = 32;
  for (let offset=0; offset<groups.length; offset+=batch*4) {
    if (current !== revision) return;
    const requests = [];
    for (let i=offset; i<Math.min(offset+batch*4,groups.length); i+=batch) {
      const chunk = groups.slice(i,i+batch);
      requests.push(projectPoints(chunk.map(group=>group[0]),epsg,4326).then(projected=>{
        chunk.forEach((group,index)=>{
          for (const point of group) [point[0],point[1]] = projected[index];
        });
      }));
    }
    await Promise.all(requests);
  }
}
const wfs = "https://openmaps.gov.bc.ca/geo/pub/WHSE_CADASTRE.PMBC_PARCEL_FABRIC_POLY_SVW/ows";
const rest = "https://delivery.maps.gov.bc.ca/arcgis/rest/services/mpcm/bcgwpub/MapServer/218/query";
const names = ["west","south","east","north"];
const statusLine = el("status");
const boxStyle = {color:"#16617b",weight:2,dashArray:"7 5",fill:false,interactive:false};
let box, preview, draft, first, drawing = false, revision = 0;
let mapMode = "class";
const ownerColours = new Map([
  ["private","#d1b466"], ["crown provincial","#66a665"], ["crown agency","#83c8b8"],
  ["untitled prov","#a9c87a"], ["federal","#698ccc"], ["first nations","#ad76bb"],
  ["first nation","#ad76bb"], ["municipal","#ed906c"], ["local government","#ed906c"],
  ["mixed ownership","#c47997"]
]);
function ownerLabel(p) {
  return p.OWNER_TYPE?.trim() || "Unspecified";
}
function ownerColour(label) {
  return ownerColours.get(label.toLowerCase()) || "#a1a9ae";
}
function parcelStyle(feature) {
  if (mapMode === "owner") {
    return {color:"#49554e",fillColor:ownerColour(ownerLabel(feature.properties)),weight:1,fillOpacity:0.68};
  }
  const k = parcelKind(feature.properties);
  return {color:["#3a745a","#794f9a","#9f5511"][k],fillColor:["#9dcbb4","#a98dc8","#f3a23b"][k],weight:k?3:1,fillOpacity:k?0.72:0.36};
}
function updateLegend() {
  const legend = el("owner-legend");
  el("class-legend").hidden = mapMode !== "class";
  legend.hidden = mapMode !== "owner";
  legend.replaceChildren();
  if (legend.hidden) return;
  const owners = new Set();
  preview?.eachLayer(layer => owners.add(ownerLabel(layer.feature.properties)));
  for (const label of [...owners].sort()) {
    const item = document.createElement("li");
    const swatch = document.createElement("i");
    swatch.style.backgroundColor = ownerColour(label);
    item.append(swatch,label);
    legend.append(item);
  }
}
document.querySelectorAll('input[name="map-mode"]').forEach(input=>{
  input.addEventListener("change",()=>{
    mapMode = input.value;
    preview?.setStyle(parcelStyle);
    updateLegend();
  });
});
const labels = L.layerGroup().addTo(map);
function parcelLabel(p) {
  const kind = parcelKind(p);
  if (kind === 1 || p.PARCEL_CLASS === "Road") return "";
  const pid = String(p.PID || "").replace(/^(\d{3})(\d{3})(\d{3})$/, "$1-$2-$3");
  return [kind === 2 ? "SRW" : pid, p.PLAN_NUMBER].filter(Boolean).join("\n");
}

function updateLabels() {
  labels.clearLayers();
  if (!preview || !el("parcel-labels").checked || map.getZoom() < 17) return;
  const viewport = map.getBounds();
  const occupied = [];
  preview.eachLayer(layer => {
    if (!viewport.intersects(layer.getBounds())) return;
    const text = parcelLabel(layer.feature.properties);
    if (!text) return;
    const anchor = layer.getCenter();
    if (!viewport.contains(anchor)) return;
    const geometry = layer.feature.geometry;
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    const point = [anchor.lng,anchor.lat];
    if (!polygons.some(([outer,...holes]) => insideRing(point,outer) && !holes.some(h => insideRing(point,h)))) return;

    const content = document.createElement("span");
    content.textContent = text;
    const label = L.tooltip({direction:"center",className:"parcel-label",opacity:1})
      .setLatLng(anchor).setContent(content).addTo(labels);
    const rect = label.getElement().getBoundingClientRect();
    const overlaps = occupied.some(other => rect.left < other.right + 3 && rect.right > other.left - 3 &&
      rect.top < other.bottom + 3 && rect.bottom > other.top - 3);
    if (overlaps) labels.removeLayer(label);
    else occupied.push(rect);
  });
}
el("parcel-labels").addEventListener("change",updateLabels);
map.on("moveend",updateLabels);
function endDrawing() {
  drawing = false;
  first = null;
  if (draft) map.removeLayer(draft);
  draft = null;
  el("map").classList.remove("drawing");
  el("draw").textContent = "Draw a box";
  map.doubleClickZoom.enable();
}
function clearSelection() {
  revision++;
  el("download").removeAttribute("href");
  el("export-crs").textContent = "";
  if (box) map.removeLayer(box);
  if (preview) map.removeLayer(preview);
  preview = undefined;
  labels.clearLayers();
  updateLegend();
}
function parcelKind(p) {
  if (/statutory\s+(?:row|right)|\bvolumetric\s+srw\b/i.test(p.PARCEL_NAME || "")) return 2;
  return /interest/i.test(p.PARCEL_CLASS || "") ? 1 : 0;
}
// Ray casting in GeoJSON longitude/latitude; inner rings exclude holes.
function insideRing([x,y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax,ay] = ring[i], [bx,by] = ring[j];
    if ((ay > y) !== (by > y) && x < (bx-ax)*(y-ay)/(by-ay)+ax) inside = !inside;
  }
  return inside;
}

async function addressForLot(geometry, bounds) {
  const url = new URL("https://geocoder.api.gov.bc.ca/sites/within.json");
  url.search = new URLSearchParams({
    bbox:bounds.toBBoxString(), locationDescriptor:"parcelPoint",
    excludeUnits:"true", maxResults:"100", outputSRS:"4326"
  });
  const response = await fetch(url,{signal:AbortSignal.timeout(12000)});
  if (!response.ok) throw Error("Address lookup failed");
  const {features} = await response.json();
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const addresses = new Set();
  for (const site of features) {
    if (site.geometry?.type !== "Point" || !site.properties.streetAddress || site.properties.civicNumber == null) continue;
    const point = site.geometry.coordinates;
    if (polygons.some(([outer,...holes]) =>
      insideRing(point,outer) && !holes.some(hole => insideRing(point,hole)))) {
      addresses.add(site.properties.streetAddress);
    }
  }
  const match = addresses.size ? "Address points inside parcel: " + [...addresses].join(" · ")
    : "No matching address point returned";
  return features.length >= 100 ? match + " (lookup reached 100 results)" : match;
}

function previewQuery() {
  return L.esri.query({url:rest.slice(0,-6),useCors:false,isModern:false});
}
function requestPreview(query, method) {
  return new Promise((resolve,reject)=>{
    const timeout = setTimeout(()=>reject(Error("Preview timed out")),30000);
    query[method]((error,result,raw)=>{
      clearTimeout(timeout);
      if (error || !raw || raw.exceededTransferLimit) reject(error || Error("Incomplete response"));
      else resolve(result);
    });
  });
}
async function select(bounds, zoom) {
  endDrawing();
  clearSelection();
  const current = revision;
  const coords = [bounds.getWest(),bounds.getSouth(),bounds.getEast(),bounds.getNorth()];
  names.forEach((key,i) => { el(key).value = coords[i]; });
  box = L.rectangle(bounds,boxStyle).addTo(map);
  if (zoom) map.fitBounds(bounds,{padding:[32,32],maxZoom:18});
  // Give both servers the same polygon in the native parcel CRS.
  const [west,south,east,north] = coords;
  const centreLongitude = (west + east) / 2;
  const zone = Math.floor((centreLongitude + 180) / 6) + 1;
  if (zone < 7 || zone > 11) {
    statusLine.textContent = "Select a box centred in a British Columbia UTM zone (7–11).";
    return;
  }
  const epsg = 26900 + zone;
  el("export-crs").textContent = "NAD83 / UTM zone " + zone + "N (EPSG:" + epsg + ")";
  // BC removes duplicate multipoint vertices. Close the ring after projection.
  const corners = [[west,south],[west,north],[east,north],[east,south]];
  statusLine.textContent = "Requesting selection coordinates from BC…";
  let ring;
  try {
    ring = await projectPoints(corners,4326,3005);
    ring.push(ring[0]);
  } catch {
    if (current === revision) statusLine.textContent = "BC could not project the selection. Please try again.";
    return;
  }
  if (current !== revision) return;
  const wkt = "POLYGON((" + ring.map(point => point.join(" ")).join(",") + "))";
  const download = new URL(wfs);
  download.search = new URLSearchParams({service:"WFS",version:"1.0.0",request:"GetFeature",
    typeName:"pub:WHSE_CADASTRE.PMBC_PARCEL_FABRIC_POLY_SVW",CQL_FILTER:"INTERSECTS(SHAPE,"+wkt+")",srsName:"EPSG:"+epsg,outputFormat:"SHAPE-ZIP"});
  el("download").href = download.href;
  statusLine.textContent = "Loading parcel preview…";
  try {
    const selectionQuery = previewQuery();
    Object.assign(selectionQuery.params, {
      geometry:{rings:[ring],spatialReference:{wkid:3005}},
      geometryType:"esriGeometryPolygon", inSR:3005, spatialRel:"esriSpatialRelIntersects"
    });
    const matches = await requestPreview(selectionQuery,"ids");
    if (current !== revision) return;
    const ids = matches ?? [];
    const features = [];
    // Small batches also keep JSONP GET URLs below typical length limits.
    const batchSize = 90;
    for (let start = 0; start < ids.length; start += batchSize) {
      statusLine.textContent = `Loading parcels: ${start.toLocaleString()} of ${ids.length.toLocaleString()}…`;
      const batch = ids.slice(start,start + batchSize);
      const query = previewQuery().featureIds(batch)
        .fields(["OBJECTID","PID","PARCEL_NAME","PARCEL_CLASS","PLAN_NUMBER","OWNER_TYPE"]);
      query.params.outSR = epsg;
      const page = await requestPreview(query,"run");
      if (current !== revision) return;
      const returned = new Set(page.features.map(feature => feature.properties.OBJECTID));
      if (page.features.length !== batch.length || !batch.every(id => returned.has(id))) {
        throw Error("Incomplete parcel batch");
      }
      await projectPreview(page.features,epsg,current);
      if (current !== revision) return;
      features.push(...page.features);
    }
    const data = {type:"FeatureCollection",features};
    if (current !== revision) return;
    data.features.sort((a,b)=>parcelKind(a.properties)-parcelKind(b.properties));
    preview = L.geoJSON(data,{style:parcelStyle,onEachFeature:(feature,layer)=>{
      const p = feature.properties;
      const content = document.createElement("div");
      const details = document.createElement("div");
      details.textContent = [p.PARCEL_NAME,p.PARCEL_CLASS,p.PLAN_NUMBER,p.PID].filter(Boolean).join(" · ");
      const owner = document.createElement("div");
      owner.textContent = "Owner type: " + (p.OWNER_TYPE || "Unspecified");
      const reserve = document.createElement("div");
      content.append(details,owner,reserve);
      layer.bindPopup(content);
      let reserveRequest = 0;
      layer.on("popupopen",async ({popup})=>{
        const sequence = ++reserveRequest;
        reserve.textContent = "Checking reserve boundary…";
        const query = L.esri.query({
          url:"https://delivery.maps.gov.bc.ca/arcgis/rest/services/mpcm/bcgwpub/MapServer/34",
          useCors:false,isModern:false
        }).intersects(popup.getLatLng()).fields(["ENGLISH_NAME"]).returnGeometry(false);
        try {
          const result = await requestPreview(query,"run");
          if (sequence !== reserveRequest) return;
          const names = [...new Set(result.features.map(f=>f.properties.ENGLISH_NAME).filter(Boolean))];
          reserve.textContent = "Reserve at selected point: " +
            (names.join(", ") || (result.features.length ? "Mapped reserve" : "No mapped match"));
        } catch {
          if (sequence !== reserveRequest) return;
          reserve.textContent = "Reserve boundary lookup unavailable";
        }
        if (layer.isPopupOpen()) popup.update();
      });
      if (parcelKind(p) || p.PARCEL_CLASS === "Road") return;
      const address = document.createElement("strong");
      content.prepend(address);
      let lookup;
      layer.on("popupopen",async ()=>{
        address.textContent = "Looking up street address…";
        try {
          lookup ??= addressForLot(feature.geometry,layer.getBounds());
          address.textContent = await lookup;
        } catch {
          lookup = undefined;
          address.textContent = "Street address lookup unavailable";
        }
        if (layer.isPopupOpen()) layer.getPopup().update();
      });
    }}).addTo(map);
    updateLegend();
    box.bringToFront();
    updateLabels();
    const count=data.features.length;
    statusLine.textContent=count+" parcel records in preview · "+data.features.filter(f=>parcelKind(f.properties)===2).length+" mapped SRWs";
  } catch {
    if (current===revision) statusLine.textContent="Preview unavailable. You can still request the shapefile directly from BC OpenMaps.";
  }
}
el("draw").onclick=()=>{
  if(drawing){endDrawing();statusLine.textContent="Drawing cancelled.";return;}
  drawing=true;map.doubleClickZoom.disable();el("map").classList.add("drawing");el("draw").textContent="Cancel drawing";
  statusLine.textContent="Click or tap two opposite corners on the map.";
};
map.on("click",e=>{
  if(!drawing)return;
  if(!first){first=e.latlng;draft=L.rectangle([first,first],boxStyle).addTo(map);statusLine.textContent="Select the opposite corner.";return;}
  if(first.lat===e.latlng.lat || first.lng===e.latlng.lng)return;
  select(L.latLngBounds(first,e.latlng),false);
});
map.on("mousemove",e=>{if(drawing && first)draft.setBounds([first,e.latlng]);});
el("bounds").oninput=()=>{endDrawing();clearSelection();statusLine.textContent="Apply coordinates to select the new box.";};
function apply(){
  const [w,s,e,n]=names.map(key=>el(key).valueAsNumber);
  if(!(w>=-180 && e<=180 && s>=-85 && n<=85 && w<e && s<n)){statusLine.textContent="Enter valid coordinates with west below east and south below north.";return;}
  select(L.latLngBounds([s,w],[n,e]),true);
}
el("bounds").onsubmit=e=>{e.preventDefault();apply();};
apply();
