"""Compare preview records, the delivered ZIP, and a locally filtered WFS extract."""
import argparse
import hashlib
import json
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import geopandas as gpd
import requests
from shapely.geometry import Polygon, shape

ARC = "https://delivery.maps.gov.bc.ca/arcgis/rest/services/mpcm/bcgwpub/MapServer/218/query"
WFS = "https://openmaps.gov.bc.ca/geo/pub/WHSE_CADASTRE.PMBC_PARCEL_FABRIC_POLY_SVW/ows"
LAYER = "pub:WHSE_CADASTRE.PMBC_PARCEL_FABRIC_POLY_SVW"
FIELDS = ["PID", "PLAN_NUMBER", "PARCEL_NAME", "PARCEL_CLASS", "OWNER_TYPE"]
DBF = ["PID", "PLAN_NUMBE", "PARCEL_NAM", "PARCEL_CLA", "OWNER_TYPE"]
CASES = {
    "Vancouver": (-123.0604, 49.2488, -123.0575, 49.2507),
    "Oak Bay": (-123.320, 48.426, -123.316, 48.429),
    "Kelowna": (-119.499, 49.887, -119.495, 49.889),
    "Offshore": (-130.01, 50.0, -130.009, 50.001),
}


def download(url, params):
    response = requests.get(url, params=params, timeout=(10, 90))
    response.raise_for_status()
    return response


def records(frame, fields):
    return [tuple(row) for row in frame[fields].fillna("").itertuples(index=False, name=None)]


def audit(bounds, reference=None):
    west, south, east, north = bounds
    corners = [[west,south],[west,north],[east,north],[east,south]]
    projection_url = "https://delivery.maps.gov.bc.ca/arcgis/rest/services/Utilities/Geometry/GeometryServer/project"
    projected = download(projection_url, dict(
        f="json", inSR=4326, outSR=3005, transformation=1188, transformForward="false",
        geometries=json.dumps({"geometryType":"esriGeometryMultipoint","geometries":[{"points":corners}]}),
    )).json()
    points = projected["geometries"][0]["points"]
    if len(points) != len(corners):
        raise ValueError("Provincial geometry service returned an incomplete selection")
    polygon = Polygon(points)
    epsg = 26901 + int(((west + east) / 2 + 180) // 6)
    params = dict(service="WFS", version="1.0.0", request="GetFeature", typeName=LAYER)
    archive = download(WFS, dict(params, CQL_FILTER=f"INTERSECTS(SHAPE,{polygon.wkt})",
                                 srsName=f"EPSG:{epsg}", outputFormat="SHAPE-ZIP")).content
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "parcels.zip"
        path.write_bytes(archive)
        exported = gpd.read_file(path)
    # Select independently on the client from a larger native-CRS neighbourhood.
    expanded = polygon.buffer(25).bounds
    nearby = download(WFS, dict(params, bbox=",".join(map(str, expanded))+",EPSG:3005",
                                srsName="EPSG:3005", outputFormat="json")).json()
    if int(nearby["numberMatched"]) != len(nearby["features"]):
        raise ValueError("Reference extract incomplete")
    local = [f for f in nearby["features"] if shape(f["geometry"]).intersects(polygon)]
    spatial = dict(geometry=json.dumps({"rings":[list(polygon.exterior.coords)]}),
                   geometryType="esriGeometryPolygon", inSR=3005, spatialRel="esriSpatialRelIntersects")
    ids = download(ARC, dict(spatial, where="1=1", f="json", returnIdsOnly="true")).json()["objectIds"] or []
    features = []
    for start in range(0,len(ids),90):
        batch = ids[start:start+90]
        page = download(ARC, dict(objectIds=",".join(map(str,batch)), f="geojson", outSR=epsg,
                                  outFields="OBJECTID,"+",".join(FIELDS))).json()["features"]
        if Counter(batch) != Counter(f["properties"]["OBJECTID"] for f in page):
            raise ValueError("Preview batch incomplete")
        features.extend(page)
    keys = records(exported, DBF)
    def key(feature):
        return tuple(feature["properties"].get(field) or "" for field in FIELDS)
    preview_keys = Counter(map(key,features))
    local_keys = Counter(map(key,local))
    export_keys = Counter(keys)
    native = exported.to_crs(3005)
    preview_geoms = gpd.GeoSeries([shape(f["geometry"]) for f in features],crs=epsg).to_crs(3005)
    zipped = dict(zip(keys,native.geometry))
    distances = [geom.hausdorff_distance(zipped[key(f)]) for f,geom in zip(features,preview_geoms)
                 if preview_keys[key(f)] == export_keys[key(f)] == 1]
    report = dict(bounds=bounds, requested_epsg=epsg, delivered_epsg=exported.crs.to_epsg(),
                zip_sha256=hashlib.sha256(archive).hexdigest(), preview=len(features), exported=len(keys),
                local_intersections=len(local), preview_only=sum((preview_keys-export_keys).values()),
                export_only=sum((export_keys-preview_keys).values()), local_only=sum((local_keys-export_keys).values()),
                export_only_vs_local=sum((export_keys-local_keys).values()), invalid=int((~native.is_valid).sum()),
                empty=int(native.is_empty.sum()), uniquely_paired=len(distances),
                max_preview_export_hausdorff_m=max(distances,default=None))

    if reference:
        bulk = gpd.read_file(reference, layer="PMBC_PARCEL_FABRIC_POLY_SVW", bbox=polygon.bounds)
        if bulk.crs.to_epsg() != 3005:
            raise ValueError("Use the EPSG:3005 geodatabase from the catalogue")
        bulk = bulk[bulk.intersects(polygon)].set_index("PARCEL_FABRIC_POLY_ID")
        actual = native.set_index("PARCEL_FAB")
        if not bulk.index.is_unique or not actual.index.is_unique:
            raise ValueError("Duplicate fabric IDs in reference or ZIP")
        common = bulk.index.intersection(actual.index)
        report["bulk_missing_from_zip"] = bulk.index.difference(actual.index).tolist()
        report["zip_missing_from_bulk"] = actual.index.difference(bulk.index).tolist()
        mismatches = []
        distances = []
        for fabric_id in common:
            expected, received = bulk.loc[fabric_id], actual.loc[fabric_id]
            if expected[FIELDS].fillna("").tolist() != received[DBF].fillna("").tolist():
                mismatches.append(int(fabric_id))
            distances.append(expected.geometry.hausdorff_distance(received.geometry))
        report["bulk_attribute_mismatch_ids"] = mismatches
        report["max_bulk_export_hausdorff_m"] = max(distances,default=None)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bbox", type=float, nargs=4, metavar=("WEST","SOUTH","EAST","NORTH"))
    parser.add_argument("--reference", type=Path, help="Extracted provincial EPSG:3005 .gdb directory")
    args = parser.parse_args()
    results = {"retrieved_utc":datetime.now(timezone.utc).isoformat(),"cases":{}}
    for name, bounds in ({"custom":args.bbox} if args.bbox else CASES).items():
        try:
            results["cases"][name] = audit(bounds,args.reference)
        except Exception as error:
            results["cases"][name] = {"bounds":bounds,"error":str(error)}
    print(json.dumps(results,indent=2))
